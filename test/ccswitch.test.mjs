import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { readSource, migration, describeRoute } from '../src/ccswitch.js';
import { peer } from '../scripts/ccswitch-peer.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const router = '// test router';
const route = {
  name: 'example',
  source: 'win',
  destination: 'mac',
  routerSha256: sha(router),
  host: 'test@mac',
  identity: 'fixture',
};
const nonce = () => randomBytes(16).toString('hex');
function setup(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'cc-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const token = nonce();
  const config = {
    auth: { OPENAI_API_KEY: token },
    config:
      'model = "example"\nmodel_provider = "demo"\n[model_providers.demo]\nname = "Demo"\nbase_url = "http://127.0.0.1:15722/v1"\nrequires_openai_auth = true\n',
    modelCatalog: { models: [] },
  };
  const init = (file, source) => {
    const db = new DatabaseSync(file);
    db.exec(
      'PRAGMA user_version=31;PRAGMA journal_mode=WAL; CREATE TABLE providers (id TEXT, app_type TEXT,name TEXT,settings_config TEXT,meta TEXT,is_current INTEGER,in_failover_queue INTEGER,created_at INTEGER,category TEXT, provider_type TEXT,PRIMARY KEY(id,app_type)); CREATE TABLE provider_endpoints(id INTEGER PRIMARY KEY,provider_id TEXT,app_type TEXT,url TEXT,added_at INTEGER);'
    );
    db.prepare("INSERT INTO providers VALUES ('active','codex','Existing','{}','{}',1,0,1,null,null)").run();
    if (source) {
      db.prepare("INSERT INTO providers VALUES ('test','codex','example',?,'{}',0,0,1,null,null)").run(
        JSON.stringify(config)
      );
      db.prepare(
        "INSERT INTO provider_endpoints VALUES (1,'test','codex','http://127.0.0.1:15722/v1',1)"
      ).run();
    }
    db.close();
  };
  const source = path.join(dir, 'win.db'),
    target = path.join(dir, 'mac.db');
  init(source, true);
  init(target, false);
  let pid = 0,
    starts = 0;
  const options = {
    file: target,
    home: path.join(dir, 'peer'),
    policy: { name: route.name, routerSha256: sha(router) },
    health: async () => pid,
    start: async () => {
      starts++;
      return (pid = 921);
    },
    stop: async (id) => {
      assert.equal(id, pid);
      pid = 0;
    },
  };
  const requests = [];
  const act = migration(
    { ...route, dbPath: source },
    {
      router: () => router,
      transport: async (req) => {
        requests.push(req.action);
        if (req.action !== 'apply') assert.ok(!JSON.stringify(req).includes(token));
        const result = await peer(req, options);
        assert.ok(!JSON.stringify(result).includes(token));
        return result;
      },
    }
  );
  return {
    dir,
    source,
    target,
    act,
    token,
    config,
    requests,
    options,
    starts: () => starts,
    query: (sql, ...params) => {
      const db = new DatabaseSync(target);
      try {
        return db.prepare(sql).all(...params);
      } finally {
        db.close();
      }
    },
  };
}
test('ccSwitch import stages no credentials in preview, backs up, verifies, never switches and rolls back exactly its own row', async (t) => {
  const a = setup(t);
  const operationId = nonce();
  const p = await a.act.inspect();
  assert.equal(p.compatible, true);
  assert.equal(p.router, 'install');
  assert.equal(a.starts(), 0);
  assert.equal(a.query('SELECT id FROM providers').length, 1);
  assert.ok(!JSON.stringify([p, describeRoute(route)]).includes(a.token));
  const r = await a.act.apply(operationId, p);
  assert.equal(r.verified, true);
  assert.equal(a.starts(), 1);
  assert.equal(a.query('SELECT id FROM providers WHERE is_current=1')[0].id, 'active');
  assert.equal(
    JSON.parse(a.query("SELECT settings_config FROM providers WHERE name='example'")[0].settings_config).auth
      .OPENAI_API_KEY,
    a.token
  );
  const backup = new DatabaseSync(path.join(a.options.home, operationId, 'backup.db'), { readOnly: true });
  assert.equal(backup.prepare('SELECT count(*) n FROM providers').get().n, 1);
  backup.close();
  assert.equal((await a.act.receipt(operationId)).verified, true);
  const duplicate = await a.act.inspect();
  assert.equal(duplicate.router, 'ready');
  assert.equal(duplicate.existing, 'identical');
  await assert.rejects(a.act.apply(nonce(), p));
  assert.equal(a.query('select * from provider_endpoints').length, 1);
  const undo = await a.act.rollback(operationId);
  assert.equal(undo.rolledBack, true);
  assert.equal(a.query('select * from providers').length, 1);
  assert.equal(a.query('select * from provider_endpoints').length, 0);
  assert.equal((await a.act.receipt(operationId)).rolledBack, true);
});
test('stale source, untrusted settings and target conflicts fail closed before write', async (t) => {
  const a = setup(t),
    p = await a.act.inspect();
  const db = new DatabaseSync(a.source);
  const set = db.prepare("update providers set settings_config=? where id='test'");
  set.run(JSON.stringify({ ...a.config, config: a.config.config + 'model_reasoning_effort = "high"\n' }));
  await assert.rejects(a.act.apply(nonce(), p));
  set.run(
    JSON.stringify({ ...a.config, config: a.config.config + '[mcp_servers.untrusted]\ncommand = "unsafe"\n' })
  );
  assert.throws(() => readSource(a.source, 'example'));
  set.run(JSON.stringify(a.config));
  db.close();
  a.query("UPDATE providers SET name='example' WHERE id='active'");
  await assert.rejects(a.act.apply(nonce(), p));
  assert.equal(a.starts(), 0);
  assert.equal(a.query('SELECT id FROM providers').length, 1);
});
test('edited or activated imports cannot be rolled back and a failed transaction cannot switch providers', async (t) => {
  const a = setup(t),
    id = nonce();
  await a.act.apply(id, await a.act.inspect());
  a.query("UPDATE providers SET settings_config='{}' WHERE name='example'");
  await assert.rejects(a.act.rollback(id));
  assert.equal(a.query('SELECT id FROM providers').length, 2);
  const b = setup(t);
  const orig = await b.act.inspect();
  b.query('CREATE UNIQUE INDEX one_app ON providers(app_type)');
  await assert.rejects(b.act.apply(nonce(), orig));
  assert.equal(b.query('SELECT id FROM providers').length, 1);
  assert.equal(await b.options.health(), 0);
});
