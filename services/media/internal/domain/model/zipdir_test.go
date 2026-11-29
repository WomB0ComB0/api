package model

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"fmt"
	"strings"
	"testing"

	"api/media/internal/pkg/apperr"
)

// buildZIP writes n empty stored entries, each carrying comment in the central directory only.
func buildZIP(t *testing.T, n int, comment string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for i := 0; i < n; i++ {
		if _, err := zw.CreateHeader(&zip.FileHeader{Name: fmt.Sprintf("f%05d.txt", i), Method: zip.Store, Comment: comment}); err != nil {
			t.Fatalf("zip create: %v", err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	return buf.Bytes()
}

func mustEOCD(t *testing.T, z []byte) int {
	t.Helper()
	eocd := findZIPEOCD(z)
	if eocd < 0 {
		t.Fatalf("fixture has no end-of-central-directory record")
	}
	return eocd
}

func clone(b []byte) []byte { return append([]byte{}, b...) }

// withZip64 re-terminates z with a zip64 end record + locator and a marker-filled EOCD, the way
// large-archive writers do. entries and dirSize override the zip64 values when non-zero.
func withZip64(t *testing.T, z []byte, entries, dirSize uint64) []byte {
	t.Helper()
	le := binary.LittleEndian
	eocd := mustEOCD(t, z)
	if entries == 0 {
		entries = uint64(le.Uint16(z[eocd+10:]))
	}
	if dirSize == 0 {
		dirSize = uint64(le.Uint32(z[eocd+12:]))
	}
	dirOffset := uint64(le.Uint32(z[eocd+16:]))

	rec := make([]byte, zip64EOCDLen)
	le.PutUint32(rec[0:], zip64EOCDSignature)
	le.PutUint64(rec[4:], zip64EOCDLen-12)
	le.PutUint16(rec[12:], 45)
	le.PutUint16(rec[14:], 45)
	le.PutUint64(rec[24:], entries)
	le.PutUint64(rec[32:], entries)
	le.PutUint64(rec[40:], dirSize)
	le.PutUint64(rec[48:], dirOffset)

	loc := make([]byte, zip64LocatorLen)
	le.PutUint32(loc[0:], zip64LocatorSig)
	le.PutUint64(loc[8:], uint64(eocd))
	le.PutUint32(loc[16:], 1)

	end := make([]byte, zipEOCDLen)
	le.PutUint32(end[0:], zipEOCDSignature)
	le.PutUint16(end[8:], zipMarkerRecords16)
	le.PutUint16(end[10:], zipMarkerRecords16)
	le.PutUint32(end[12:], zipMarkerOffset32)
	le.PutUint32(end[16:], zipMarkerOffset32)

	out := clone(z[:eocd])
	out = append(out, rec...)
	out = append(out, loc...)
	return append(out, end...)
}

func expectZIPRejected(t *testing.T, name string, z []byte, wantMsg string) {
	t.Helper()
	err := ValidateZIPContent(z)
	if !apperr.IsType(err, apperr.TypeValidation) || !strings.Contains(err.Error(), wantMsg) {
		t.Fatalf("%s: expected validation error containing %q, got %v", name, wantMsg, err)
	}
}

func TestZIPPreflightAcceptsOrdinaryArchives(t *testing.T) {
	atLimit := buildZIP(t, maxZIPEntries, "")
	if err := ValidateZIPContent(atLimit); err != nil {
		t.Fatalf("expected %d-entry archive to pass, got %v", maxZIPEntries, err)
	}

	// Data prepended before the archive (self-extractor style) shifts every offset; archive/zip
	// compensates with a base offset and the preflight must follow it.
	small := buildZIP(t, 3, "")
	prefixed := append(bytes.Repeat([]byte{'#'}, 1000), small...)
	if _, err := zip.NewReader(bytes.NewReader(prefixed), int64(len(prefixed))); err != nil {
		t.Fatalf("fixture: prefixed archive should be readable: %v", err)
	}
	if err := ValidateZIPContent(prefixed); err != nil {
		t.Fatalf("expected prefixed archive to pass, got %v", err)
	}

	z64 := withZip64(t, small, 0, 0)
	if r, err := zip.NewReader(bytes.NewReader(z64), int64(len(z64))); err != nil || len(r.File) != 3 {
		t.Fatalf("fixture: zip64-terminated archive should be readable: %v", err)
	}
	if err := ValidateZIPContent(z64); err != nil {
		t.Fatalf("expected zip64-terminated archive to pass, got %v", err)
	}
}

func TestZIPPreflightRejectsOversizedDirectories(t *testing.T) {
	le := binary.LittleEndian

	// Declared entry count over the cap.
	tooMany := buildZIP(t, maxZIPEntries+1, "")
	expectZIPRejected(t, "declared count", tooMany, "maximum entry count")

	// Understated count: archive/zip reads every header regardless and only compares the count
	// modulo 65536, so the header walk has to catch it before zip.NewReader runs.
	understated := clone(tooMany)
	eocd := mustEOCD(t, understated)
	le.PutUint16(understated[eocd+8:], 1)
	le.PutUint16(understated[eocd+10:], 1)
	expectZIPRejected(t, "understated count", understated, "maximum entry count")

	// Declared central directory size over the cap.
	small := buildZIP(t, 3, "")
	bigDir := clone(small)
	eocd = mustEOCD(t, bigDir)
	le.PutUint32(bigDir[eocd+12:], maxZIPCentralDirectoryBytes+1)
	expectZIPRejected(t, "declared directory size", bigDir, "central directory exceeds")

	// Few entries but huge central-directory comments: the real directory is over the byte cap.
	wide := buildZIP(t, 70, strings.Repeat("c", 65000))
	expectZIPRejected(t, "wide directory", wide, "central directory exceeds")

	// Same archive with the declared size understated: archive/zip falls back to the declared
	// offset, which still holds a valid header, so the walk from that offset must catch it.
	understatedSize := clone(wide)
	eocd = mustEOCD(t, understatedSize)
	le.PutUint32(understatedSize[eocd+12:], zipDirHeaderLen)
	expectZIPRejected(t, "understated directory size", understatedSize, "central directory exceeds")

	// zip64 values are checked too.
	expectZIPRejected(t, "zip64 count", withZip64(t, small, 5000, 0), "maximum entry count")
	expectZIPRejected(t, "zip64 directory size", withZip64(t, small, 0, maxZIPCentralDirectoryBytes+1), "central directory exceeds")
}

// withIgnoredZip64Locator re-terminates z with a benign zip64 end record behind a locator that
// archive/zip ignores (locatorField set to value), and a 32-bit end record that declares
// entries32 entries and a zip64 size marker while pointing at the real central directory.
func withIgnoredZip64Locator(t *testing.T, z []byte, locatorField int, value uint32, entries32 uint16) []byte {
	t.Helper()
	le := binary.LittleEndian
	eocd := mustEOCD(t, z)
	dirOffset := le.Uint32(z[eocd+16:])

	rec := make([]byte, zip64EOCDLen)
	le.PutUint32(rec[0:], zip64EOCDSignature)
	le.PutUint64(rec[48:], uint64(eocd)) // empty directory at the record itself

	loc := make([]byte, zip64LocatorLen)
	le.PutUint32(loc[0:], zip64LocatorSig)
	le.PutUint64(loc[8:], uint64(eocd))
	le.PutUint32(loc[zip64LocatorDisksAt:], 1)
	le.PutUint32(loc[locatorField:], value)

	end := make([]byte, zipEOCDLen)
	le.PutUint32(end[0:], zipEOCDSignature)
	le.PutUint16(end[8:], entries32)
	le.PutUint16(end[10:], entries32)
	le.PutUint32(end[12:], zipMarkerRecords16)
	le.PutUint32(end[16:], dirOffset)

	out := clone(z[:eocd])
	out = append(out, rec...)
	out = append(out, loc...)
	return append(out, end...)
}

func TestZIPPreflightFollowsIgnoredZip64Locator(t *testing.T) {
	const n = 5000
	big := buildZIP(t, n, "")
	for _, tc := range []struct {
		name  string
		field int
		value uint32
	}{
		{"locator on another disk", zip64LocatorDiskAt, 1},
		{"multi-disk locator", zip64LocatorDisksAt, 2},
	} {
		// archive/zip ignores this locator, falls back to the 32-bit record and reads every header.
		declared := withIgnoredZip64Locator(t, big, tc.field, tc.value, n)
		r, err := zip.NewReader(bytes.NewReader(declared), int64(len(declared)))
		if err != nil || len(r.File) != n {
			t.Fatalf("%s: fixture should expand to %d entries in archive/zip, got err=%v", tc.name, n, err)
		}
		if err := preflightZIPDirectory(declared); !apperr.IsType(err, apperr.TypeValidation) || !strings.Contains(err.Error(), "maximum entry count") {
			t.Fatalf("%s: expected preflight to reject the 32-bit record archive/zip uses, got %v", tc.name, err)
		}
		// With the 32-bit count understated, the header walk from its offset must still catch it.
		understated := withIgnoredZip64Locator(t, big, tc.field, tc.value, 1)
		if err := preflightZIPDirectory(understated); !apperr.IsType(err, apperr.TypeValidation) || !strings.Contains(err.Error(), "maximum entry count") {
			t.Fatalf("%s (understated count): expected preflight rejection, got %v", tc.name, err)
		}
	}
}

func TestZIPPreflightRejectsMalformedEndRecords(t *testing.T) {
	le := binary.LittleEndian
	for name, z := range map[string][]byte{
		"empty":     {},
		"too short": []byte("PK\x05\x06"),
		"no eocd":   bytes.Repeat([]byte{'x'}, 4096),
	} {
		expectZIPRejected(t, name, z, "invalid or corrupted")
	}

	small := buildZIP(t, 3, "")
	truncatedComment := clone(small)
	eocd := mustEOCD(t, truncatedComment)
	le.PutUint16(truncatedComment[eocd+20:], 500)
	expectZIPRejected(t, "truncated comment", truncatedComment, "invalid or corrupted")

	pastStart := clone(small)
	eocd = mustEOCD(t, pastStart)
	le.PutUint32(pastStart[eocd+12:], uint32(eocd+1)) // directory would start before the file
	expectZIPRejected(t, "directory before start of file", pastStart, "invalid or corrupted")
}
