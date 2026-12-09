const mongoose = require('mongoose');

// OAuth 2.1 storage for the MCP connector (Claude custom connector sign-in).
// Codes and tokens are stored only as SHA-256 hashes, so a database leak does
// not hand out working credentials.

// A client registered through dynamic client registration (RFC 7591).
const oauthClientSchema = new mongoose.Schema(
  {
    clientId: { type: String, required: true, unique: true },
    clientSecretHash: { type: String }, // only for confidential clients
    clientName: { type: String },
    redirectUris: { type: [String], required: true },
    tokenEndpointAuthMethod: { type: String, default: 'none' },
  },
  { timestamps: true }
);

// A short-lived authorization code (PKCE required).
const oauthCodeSchema = new mongoose.Schema({
  codeHash: { type: String, required: true, unique: true },
  clientId: { type: String, required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  redirectUri: { type: String, required: true },
  codeChallenge: { type: String, required: true },
  scope: { type: String },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
});

// An access token plus its refresh token. The document lives until the
// refresh token expires; refreshing rotates both and deletes the old pair.
const oauthTokenSchema = new mongoose.Schema({
  accessHash: { type: String, required: true, unique: true },
  refreshHash: { type: String, required: true, unique: true },
  clientId: { type: String, required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  scope: { type: String },
  accessExpiresAt: { type: Date, required: true },
  refreshExpiresAt: { type: Date, required: true, index: { expires: 0 } },
});

module.exports = {
  OAuthClient: mongoose.model('OAuthClient', oauthClientSchema),
  OAuthCode: mongoose.model('OAuthCode', oauthCodeSchema),
  OAuthToken: mongoose.model('OAuthToken', oauthTokenSchema),
};
