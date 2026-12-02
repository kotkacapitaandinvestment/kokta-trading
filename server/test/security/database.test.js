// The database itself. Kotka reaches Postgres only through its own server.
// Supabase also serves the public schema over its Data API to the `anon` and
// `authenticated` roles. If a table has row-level security off, or those roles
// hold rights on it, anyone with the project's public key can read and change
// it. A migration that adds a table must also enable row-level security on it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from './helpers.js';

after(() => prisma.$disconnect());

test('every table has row-level security switched on', async () => {
  const open = await prisma.$queryRaw`
    SELECT c.relname FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity
    ORDER BY 1`;
  assert.deepEqual(
    open.map((r) => r.relname),
    [],
    'Add ALTER TABLE "<name>" ENABLE ROW LEVEL SECURITY; to the migration that creates these tables',
  );
});

test("Supabase's public API roles hold no rights on Kotka's tables", async (t) => {
  const roles = (await prisma.$queryRaw`
    SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')`).map((r) => r.rolname);
  if (!roles.length) return t.skip('not a Supabase database');
  for (const role of roles) {
    const tables = await prisma.$queryRaw`
      SELECT c.relname FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')
        AND has_table_privilege(${role}, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')`;
    assert.deepEqual(tables.map((r) => r.relname), [], `${role} can reach these tables`);
    const sequences = await prisma.$queryRaw`
      SELECT c.relname FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind = 'S'
        AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(${role}, c.oid, 'USAGE,SELECT,UPDATE') ELSE false END`;
    assert.deepEqual(sequences.map((r) => r.relname), [], `${role} can use these sequences`);
  }
  // Tables that later migrations create must not be granted to them either.
  const defaults = await prisma.$queryRaw`
    SELECT d.defaclacl::text AS acl FROM pg_default_acl d
    WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)
      AND d.defaclnamespace = current_schema()::regnamespace`;
  for (const { acl } of defaults) {
    for (const role of roles) assert.ok(!acl.includes(`${role}=`), `new objects would be granted to ${role}: ${acl}`);
  }
});
