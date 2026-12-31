-- One current phone and one pending command per farm. Never store the pairing
-- code, farm key or phone key directly. Only their separate SHA-256 digests.
-- A short invitation has a pin: prefix on code and a pending: prefix on a
-- requesting phone. Approval clears code and removes the phone prefix. No
-- new columns are needed, so existing approved sessions remain valid.
CREATE TABLE IF NOT EXISTS pairings (
    farm TEXT PRIMARY KEY,
    code TEXT UNIQUE,
    phone TEXT UNIQUE,
    updated INTEGER NOT NULL,
    run TEXT,
    data TEXT,
    subscription TEXT,
    command TEXT,
    deadline INTEGER,
    ack TEXT
);

-- Remember accepted IDs even after their acknowledgements have been replaced.
CREATE TABLE IF NOT EXISTS accepted_actions (
    farm TEXT NOT NULL REFERENCES pairings(farm) ON DELETE CASCADE,
    id TEXT NOT NULL,
    PRIMARY KEY (farm, id)
) WITHOUT ROWID;
