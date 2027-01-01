-- #104 shade identity. Additive, no data migration.
--
-- messages.icon is the resolved shade icon name (one of the six bundled
-- names: warning / success / failure / info / lock / bell) or NULL. It is a
-- short name, never a URL: the service worker maps it to a same-origin
-- /icons/<name>.png and never fetches a publisher-chosen host. For an
-- encrypted message it is delivery metadata next to priority and tags (both
-- already visible), not a secret.

ALTER TABLE messages ADD COLUMN icon TEXT;
