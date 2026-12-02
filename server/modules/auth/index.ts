// authRoutes: used by the server entrypoint to mount public authentication endpoints.
export { authRoutes } from './auth.module.js';

// authenticateToken: used by the server entrypoint to protect authenticated API modules.
export { authenticateToken } from './auth.middleware.js';
// authenticateWebSocket: used by WebSocket setup to verify connection tokens.
export { authenticateWebSocket } from './auth.middleware.js';
// validateApiKey: used by the server entrypoint for optional API-wide key validation.
export { validateApiKey } from './auth.middleware.js';
// onAuthTokenRevoked: used by WebSocket setup to close the sockets of a logged-out token.
export { onAuthTokenRevoked } from './auth-token.service.js';
// requestOriginPolicy: used by the server entrypoint for CORS, WebSocket upgrades and the development redirect.
export { requestOriginPolicy } from './request-origin.service.js';
// requireAllowedOrigin: used by the server entrypoint to refuse API calls from other sites.
export { requireAllowedOrigin } from './request-origin.service.js';
