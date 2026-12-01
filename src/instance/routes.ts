/**
 * The paths the instance answers itself. The library is mounted at the root of the origin
 * and answers every other path, so a path listed here must be one the library does not
 * serve: the instance looks here first, and a library route of the same name would never be
 * reached.
 */
export const own = new Set([
  '/',
  '/login',
  '/logout',
  '/disconnect',
  '/mark',
  '/confirm',
  '/records',
  '/register',
  '/register/check',
  '/register/cancel',
  '/site/dashboard',
  '/site/dashboard/login',
  '/site/dashboard/logout',
  '/site/dashboard/settings',
  '/site/dashboard/rotate',
  '/site/dashboard/previous-key',
  '/site/dashboard/delete',
  '/sites',
  '/sites/suspend',
  '/sites/limit',
  '/sites/youtube',
  '/handoff/request',
  '/handoff/accept',
  '/site/connections',
  '/site/revoke',
  '/site/enter',
  '/site/enter.js',
  '/site/session',
  '/relay/authorize',
  '/relay/token',
  '/privacy',
  '/.well-known/verily-keys.json',
]);
