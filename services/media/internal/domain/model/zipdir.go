package model

import (
	"encoding/binary"
	"fmt"

	"api/media/internal/pkg/apperr"
)

// maxZIPCentralDirectoryBytes bounds the central directory archive/zip may parse. 2000 entries with
// generous names and extra fields fit well inside it.
const maxZIPCentralDirectoryBytes = 4 << 20

const (
	zipEOCDLen            = 22
	zipEOCDSearchWindow   = 65 * 1024 // archive/zip looks for the EOCD in the last 65 KiB
	zip64LocatorLen       = 20
	zip64EOCDLen          = 56
	zipDirHeaderLen       = 46
	zipEOCDSignature      = 0x06054b50
	zip64LocatorSig       = 0x07064b50
	zip64EOCDSignature    = 0x06064b50
	zipDirHeaderSig       = 0x02014b50
	zipMarkerRecords16    = 0xffff
	zipMarkerOffset32     = 0xffffffff
	zipDirHeaderNameAt    = 28
	zipDirHeaderExtraAt   = 30
	zipDirHeaderCommentAt = 32
	zip64LocatorDiskAt    = 4  // disk holding the zip64 end record; archive/zip requires 0
	zip64LocatorDisksAt   = 16 // total number of disks; archive/zip requires 1
)

// zipDirRecord holds the central-directory fields of an (optionally zip64) end record.
type zipDirRecord struct {
	entries         uint64
	entriesThisDisk uint64
	size            uint64
	offset          uint64
	recordAt        int64 // where the end record starts; archive/zip computes the base offset from it
}

// preflightZIPDirectory bounds the central directory before zip.NewReader allocates a File for
// every header it finds. It reads the end-of-central-directory record (and the zip64 record when
// present), rejects declared entry counts or directory sizes over the limits, and then walks the
// headers from every start offset archive/zip could pick. The walk matters because archive/zip
// keeps reading headers until one fails to parse and only compares the count modulo 65536, so a
// declared count alone does not bound its work.
func preflightZIPDirectory(data []byte) error {
	eocd := findZIPEOCD(data)
	if eocd < 0 {
		return apperr.Validation("invalid or corrupted ZIP archive")
	}
	le := binary.LittleEndian
	rec32 := zipDirRecord{
		entriesThisDisk: uint64(le.Uint16(data[eocd+8:])),
		entries:         uint64(le.Uint16(data[eocd+10:])),
		size:            uint64(le.Uint32(data[eocd+12:])),
		offset:          uint64(le.Uint32(data[eocd+16:])),
		recordAt:        int64(eocd),
	}

	// Same trigger archive/zip uses to look for zip64 values.
	usesZip64 := rec32.entries == zipMarkerRecords16 || rec32.size == zipMarkerRecords16 || rec32.offset == zipMarkerOffset32
	rec64, hasZip64 := readZIP64Record(data, eocd)

	records := make([]zipDirRecord, 0, 2)
	if hasZip64 {
		records = append(records, rec64)
	}
	if !usesZip64 || !hasZip64 {
		records = append(records, rec32)
	}

	for _, rec := range records {
		if rec.entries > maxZIPEntries || rec.entriesThisDisk > maxZIPEntries {
			return apperr.Validation(fmt.Sprintf("ZIP archive exceeds maximum entry count (%d)", maxZIPEntries))
		}
		if rec.size > maxZIPCentralDirectoryBytes {
			return apperr.Validation("ZIP archive central directory exceeds maximum size")
		}
		// archive/zip reads from recordAt-size, or from the declared offset when that offset holds
		// a valid header and the computed base offset is positive. Walk both.
		start := rec.recordAt - int64(rec.size)
		if start < 0 || start >= int64(len(data)) {
			return apperr.Validation("invalid or corrupted ZIP archive")
		}
		if err := walkZIPDirectory(data, start); err != nil {
			return err
		}
		if rec.offset < uint64(start) {
			if err := walkZIPDirectory(data, int64(rec.offset)); err != nil {
				return err
			}
		}
	}
	return nil
}

// findZIPEOCD returns the offset of the end-of-central-directory record archive/zip would use:
// the last signature within the final 65 KiB whose comment fits in the file, or -1.
func findZIPEOCD(data []byte) int {
	if len(data) < zipEOCDLen {
		return -1
	}
	lowest := len(data) - zipEOCDSearchWindow
	if lowest < 0 {
		lowest = 0
	}
	for i := len(data) - zipEOCDLen; i >= lowest; i-- {
		if binary.LittleEndian.Uint32(data[i:]) != zipEOCDSignature {
			continue
		}
		commentLen := int(binary.LittleEndian.Uint16(data[i+zipEOCDLen-2:]))
		if i+zipEOCDLen+commentLen > len(data) {
			return -1 // truncated comment: archive/zip rejects the archive
		}
		return i
	}
	return -1
}

// readZIP64Record reads the zip64 end record named by a locator directly before the EOCD. It
// accepts only locators archive/zip accepts (single-disk: disk 0 of 1 disk); archive/zip ignores
// any other locator and keeps the 32-bit values, so the caller must check those instead.
func readZIP64Record(data []byte, eocd int) (zipDirRecord, bool) {
	le := binary.LittleEndian
	loc := eocd - zip64LocatorLen
	if loc < 0 || le.Uint32(data[loc:]) != zip64LocatorSig {
		return zipDirRecord{}, false
	}
	if le.Uint32(data[loc+zip64LocatorDiskAt:]) != 0 || le.Uint32(data[loc+zip64LocatorDisksAt:]) != 1 {
		return zipDirRecord{}, false
	}
	at := le.Uint64(data[loc+8:])
	if at > uint64(len(data)) || uint64(len(data))-at < zip64EOCDLen {
		return zipDirRecord{}, false
	}
	rec := data[at : at+zip64EOCDLen]
	if le.Uint32(rec) != zip64EOCDSignature {
		return zipDirRecord{}, false
	}
	return zipDirRecord{
		entriesThisDisk: le.Uint64(rec[24:]),
		entries:         le.Uint64(rec[32:]),
		size:            le.Uint64(rec[40:]),
		offset:          le.Uint64(rec[48:]),
		recordAt:        int64(at),
	}, true
}

// walkZIPDirectory counts consecutive central-directory headers from start without allocating,
// stopping where archive/zip would stop, and rejects runs over the entry or byte limits.
func walkZIPDirectory(data []byte, start int64) error {
	le := binary.LittleEndian
	size := int64(len(data))
	pos := start
	entries := 0
	for size-pos >= zipDirHeaderLen && le.Uint32(data[pos:]) == zipDirHeaderSig {
		n := int64(zipDirHeaderLen) +
			int64(le.Uint16(data[pos+zipDirHeaderNameAt:])) +
			int64(le.Uint16(data[pos+zipDirHeaderExtraAt:])) +
			int64(le.Uint16(data[pos+zipDirHeaderCommentAt:]))
		if size-pos < n {
			return nil
		}
		entries++
		if entries > maxZIPEntries {
			return apperr.Validation(fmt.Sprintf("ZIP archive exceeds maximum entry count (%d)", maxZIPEntries))
		}
		pos += n
		if pos-start > maxZIPCentralDirectoryBytes {
			return apperr.Validation("ZIP archive central directory exceeds maximum size")
		}
	}
	return nil
}
