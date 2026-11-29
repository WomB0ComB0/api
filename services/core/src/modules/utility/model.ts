import { t, type UnwrapSchema } from 'elysia';

export const UtilityModel = {
  rootResponse: t.Object({
    message: t.String(),
    service: t.Literal('core'),
    version: t.String(),
    docs: t.String(),
  }),
  statusResponse: t.Object({
    status: t.Literal('ok'),
    service: t.Literal('core'),
    version: t.String(),
  }),
  versionResponse: t.Object({
    service: t.Literal('core'),
    version: t.String(),
  }),
  infoResponse: t.Object({
    name: t.String(),
    version: t.String(),
    contact: t.String(),
    documentation_url: t.String(),
    cdn_url: t.String(),
  }),
} as const;

export type UtilityModel = {
  [K in keyof typeof UtilityModel]: UnwrapSchema<(typeof UtilityModel)[K]>;
};
