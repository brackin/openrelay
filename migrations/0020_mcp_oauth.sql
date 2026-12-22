CREATE TABLE mcp_oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX mcp_oauth_clients_created ON mcp_oauth_clients(created_at);
CREATE TABLE mcp_oauth_requests (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES mcp_oauth_clients(id),
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  state TEXT,
  challenge TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  approved_at TEXT,
  principal_id TEXT REFERENCES principals(id),
  code_hash TEXT UNIQUE,
  code_expires_at TEXT,
  consumed_at TEXT,
  consumption_id TEXT UNIQUE
);
CREATE INDEX mcp_oauth_requests_expiry ON mcp_oauth_requests(expires_at);
CREATE TABLE mcp_oauth_grants (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES mcp_oauth_clients(id),
  principal_id TEXT NOT NULL REFERENCES principals(id),
  resource TEXT NOT NULL,
  parent_token_id TEXT NOT NULL REFERENCES tokens(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE TABLE mcp_oauth_access (
  token_id TEXT PRIMARY KEY REFERENCES tokens(id),
  grant_id TEXT NOT NULL REFERENCES mcp_oauth_grants(id)
);
CREATE INDEX mcp_oauth_access_grant ON mcp_oauth_access(grant_id);
CREATE TABLE mcp_oauth_refresh (
  hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES mcp_oauth_grants(id),
  access_token_id TEXT NOT NULL REFERENCES tokens(id),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  used_at TEXT,
  rotation_id TEXT UNIQUE
);
CREATE INDEX mcp_oauth_refresh_grant ON mcp_oauth_refresh(grant_id);
