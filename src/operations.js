import { Ledger, requireValue, id, sensorName, hash } from './ledger.js';
import { dailyDue } from './schedule.js';
import { Pairing } from './pairing.js';
import { approvalFor, inboxDigest, ownThread, setApproval } from './approvals.js';
import { postWebhook } from './webhook.js';
import { Workflows } from './workflows.js';
import { buildPlan } from './plans.js';
import { Runtime, runtimeView } from './runtime.js';
import { migrationIntent } from './compose.js';
import { basic, can, visible, current, policyFor, changePolicy, sameOwner } from './access.js';
import { parseUploadRequest } from './files.js';
import { migration, describeRoute } from './ccswitch.js';

const prefix = '/api/v1/ops';
export class Operations {
  constructor(deps) {
    this.ctx = deps;
    this.ledger = new Ledger(deps.dataDir);
    this.startedAt = Date.now();
    this.pairing = new Pairing();
    this.runtime = new Runtime(deps, this.ledger);
    this.config = deps.config || {};
    this.paused = this.ledger.get('control', 'dispatch')?.paused === true;
    this.flows = new Workflows(this.ledger, {
      ...deps,
      migration: this.config.ccSwitchRoute ? migration(this.config.ccSwitchRoute) : null,
      paused: () => this.paused,
      notify: (notice) => this.deliver(notice),
    });
    for (const n of this.ledger.list('notice')) {
      if (n.delivery?.status === 'sending')
        this.ledger.save('notice', {
          ...n,
          delivery: { ...n.delivery, status: 'failed', code: 'receipt_unknown' },
        });
      if (n.delivery?.status === 'pending') this.deliver(n);
    }
    this.timer = setInterval(() => this.triggers(), 15000);
    this.timer.unref();
  }

  close() {
    this.stopped = true;
    clearInterval(this.timer);
    this.runtime.close();
    this.flows.close();
    this.ledger.close();
  }

  setPause(paused) {
    requireValue(typeof paused === 'boolean', 'invalid_paused');
    this.ledger.transaction(() => {
      this.ledger.save('control', { id: 'dispatch', paused });
      this.ledger.audit('admin', paused ? 'dispatch.paused' : 'dispatch.resumed', 'control');
    });
    this.paused = paused;
    if (!paused) {
      this.ctx.resume();
      this.flows.tick();
    }
    return { paused };
  }

  rememberDevice(bridge) {
    if (this.stopped) return;
    this.ledger.save('seen', { id: bridge.info.deviceId, lastSeen: new Date(bridge.lastSeen).toISOString() });
  }

  revoked(deviceId, token) {
    return typeof token === 'string' && !!this.ledger.get('revoked', hash(JSON.stringify([deviceId, token])));
  }

  revoke(deviceId) {
    const token = this.ctx.deviceCredential(deviceId);
    requireValue(typeof token === 'string' && token, 'device_not_individual', 409);
    const digest = hash(JSON.stringify([deviceId, token]));
    this.ledger.transaction(() => {
      this.ledger.save('revoked', { id: digest, deviceId, at: Date.now() });
      this.ledger.audit('admin', 'device.revoked', deviceId);
    });
    this.ctx.detach(deviceId);
    return { deviceId, revoked: true };
  }

  async deliver(notice) {
    const url = this.config.opsWebhookUrl;
    if (!url || this.stopped) return;
    const db = this.ledger;
    const attempts = (notice.delivery?.attempts || 0) + 1;
    const update = (status, code) => {
      if (this.stopped) return;
      const row = db.get('notice', notice.id);
      if (!row) return;
      db.save('notice', { ...row, delivery: { status, code, at: Date.now(), attempts } });
      db.audit('system', 'notice.' + status, notice.id);
    };
    update('sending');
    try {
      // No conversation, task contents, grants, webhook URLs or device secrets leave the service.
      await postWebhook(
        url,
        {
          event: 'workflow.notice',
          noticeId: notice.id,
          workflowId: notice.workflowId,
          status: notice.status,
          at: notice.at,
        },
        {
          allowedHosts: this.config.webhookAllowedHosts || [],
          timeoutMs: this.config.webhookTimeoutMs || 5000,
        }
      );
    } catch (error) {
      update('failed', error.code || 'webhook_failed');
      return;
    }
    update('delivered');
  }

  triggers(now = Date.now()) {
    this.pairing.expire(now);
    this.runtime.prune(now);
    if (this.paused || this.stopped) return;
    const db = this.ledger;
    for (const rule of db.list('rule')) {
      let marker;
      if (rule.trigger === 'daily') {
        marker = dailyDue(rule, now);
        if (marker === null) continue;
      } else {
        if (rule.trigger === 'offline' && now - this.startedAt < 60000) continue;
        const sample = rule.trigger === 'threshold' && db.readings(now).find((s) => s.id === rule.sensorId);
        if (rule.trigger === 'threshold' && (!sample || sample.stale)) continue;
        const alarming =
          rule.trigger === 'offline'
            ? this.ctx.devicesView().devices.some((d) => !d.online)
            : !!sample && !sample.stale && sample.value > rule.above;
        if (!alarming) {
          if (rule.alarming) db.save('rule', { ...rule, alarming: false });
          continue;
        }
        if (rule.alarming) continue;
        marker = sample?.sampledAt || now;
      }
      try {
        const { job } = this.flows.create(
          { template: rule.template, idempotencyKey: 'rule-' + rule.id + '-' + marker },
          { role: 'admin', id: 'admin' }
        );
        db.save('rule', { ...rule, lastFired: marker, alarming: true, lastJob: job.id, error: null });
      } catch (error) {
        db.save('rule', { ...rule, error: error.code || 'trigger_failed' });
      }
    }
  }

  snapshot(user) {
    const db = this.ledger;
    const admin = user.role === 'admin';
    const devices = this.ctx.devicesView().devices.filter((d) => visible(user, d.id));
    const onlineCount = devices.filter((d) => d.online).length;
    const attention = this.ctx.attention().filter((item) => visible(user, item.target));
    return {
      version: '2.1.0',
      runtime: runtimeView(user, this.ctx),
      autoApproval: approvalFor(db, user),
      ...(can(user, 'migrate') &&
      this.config.ccSwitchRoute &&
      [this.config.ccSwitchRoute.source, this.config.ccSwitchRoute.destination].every((d) => visible(user, d))
        ? { route: describeRoute(this.config.ccSwitchRoute) }
        : {}),
      role: user.role,
      ...(!admin
        ? {
            policy: user.policy || { templates: basic, devices: devices.map((d) => d.id), sessions: [] },
            grantRevision: user.revision || 1,
          }
        : {}),
      paused: this.paused,
      onlineCount,
      devices,
      sampledAt: Date.now(),
      attention: admin ? attention : { count: attention.length },
      sensors: !admin && user.policy ? [] : db.readings(),
      telemetry: db
        .list('telemetry')
        .filter((m) => visible(user, m.id))
        .map((m) => ({ ...m, stale: Date.now() - Date.parse(m.sampledAt) > 300000 })),
      workflows: this.flows.list(user),
      notices: db
        .list('notice')
        .filter((n) => sameOwner(user, n))
        .slice(0, 50),
      ...(admin
        ? {
            metrics: this.flows.metrics(),
            costUnit: this.config.costUnit || '',
            grants: db.list('grant').map(({ digest, ...grant }) => ({
              ...grant,
              ...(grant.role === 'operator' ? { autoApproval: approvalFor(db, grant) } : {}),
            })),
            memory: db.list('memory', 100),
            rules: db.list('rule'),
            audit: db.recentAudit(),
          }
        : {}),
    };
  }

  rule(data) {
    const { trigger, template, at, sensorId, above } = data;
    requireValue(['briefing', 'hardware'].includes(template), 'rule_not_readonly');
    const rule = { id: id(), trigger, template, createdAt: Date.now() };
    if (trigger === 'daily') {
      requireValue(typeof at === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(at), 'invalid_time');
      rule.at = at;
    } else if (trigger === 'threshold') {
      requireValue(sensorName(sensorId) && Number.isFinite(above), 'invalid_threshold');
      Object.assign(rule, { sensorId, above });
    } else requireValue(trigger === 'offline', 'invalid_trigger');
    return this.ledger.register('rule', rule);
  }

  async handle(req, res, url) {
    const { bearerFrom, isAdmin, requireAuth, sendJson, readJsonBody, isReadToken } = this.ctx;
    const token = bearerFrom(req);
    const db = this.ledger;
    if (req.method === 'POST' && url.pathname === prefix + '/pair/start') {
      await readJsonBody(req, 512);
      return sendJson(res, 201, this.pairing.start(req.socket.remoteAddress));
    }
    if (req.method === 'POST' && url.pathname === prefix + '/pair/claim') {
      const input = await readJsonBody(req, 512);
      const data = this.pairing.claim(input?.claim, db);
      return sendJson(res, data.status === 'pending' ? 202 : 200, data);
    }
    const user = isAdmin(token) ? { role: 'admin', id: 'admin' } : db.principal(token);
    if (!user) {
      requireValue(!isReadToken(token), 'insufficient_scope', 403);
      requireAuth(req, res);
      return;
    }
    if (req.method === 'POST' && url.pathname === prefix + '/pair/approve') {
      requireValue(user.role === 'admin', 'insufficient_scope', 403);
      const data = await readJsonBody(req, 1024);
      requireValue(data && typeof data === 'object', 'object_required');
      data.policy = policyFor(data.policy, this.ctx.devicesView().devices);
      return sendJson(res, 200, this.pairing.approve(data, db));
    }
    const match = url.pathname
      .slice(prefix.length)
      .match(/^\/?([a-z]*)(?:\/([0-9a-f]{32})(?:\/([a-z]+))?)?$/);
    requireValue(match, 'not_found', 404);
    const [, section, key, action] = match;
    const method = req.method;
    const get = method === 'GET';
    const post = method === 'POST';
    const reply = (value, status = 200) => sendJson(res, status, value);
    const admin = user.role === 'admin';
    if (section === 'uploads' && !key && post) {
      requireValue(
        can(user, 'handoff') || can(user, 'verify') || can(user, 'runtime'),
        'insufficient_scope',
        403
      );
      const { files } = await parseUploadRequest(req);
      requireValue(current(user, db), 'grant_expired', 403);
      requireValue(files.length === 1 && files[0].data.length > 0, 'single_upload_required');
      const { name, mimeType, data } = files[0];
      const digest = await inboxDigest(data);
      requireValue(current(user, db), 'grant_expired', 403);
      if (!admin) {
        const total = db
          .list('uploadOwner')
          .filter((x) => x.owner === user.id)
          .reduce((n, x) => n + x.size, 0);
        requireValue(total + data.length <= 100 * 1024 * 1024, 'upload_quota', 413);
      }
      const file = this.ctx.files.saveBuffer(name, mimeType, data);
      db.save('uploadOwner', {
        id: file.fileId,
        owner: user.id,
        grantRevision: user.revision || 1,
        size: file.size,
        inboxDigest: digest,
      });
      return reply({ files: [file] }, 201);
    }
    const body = post || method === 'PUT' ? await readJsonBody(req, 64000) : {};
    requireValue(current(user, db), 'grant_expired', 403);
    requireValue(body && typeof body === 'object' && !Array.isArray(body), 'object_required');
    if (section === 'sensors' && post && !key) {
      requireValue(admin || (user.role === 'sensor' && user.sensorId === body.id), 'insufficient_scope', 403);
      const result = db.ingest(body, user.id);
      if (!result.duplicate) this.triggers();
      return reply(result);
    }
    requireValue(admin || user.role === 'operator', 'insufficient_scope', 403);
    if (!section && !key && get) return reply(this.snapshot(user));
    if (section === 'readiness' && get && !key) {
      const target = url.searchParams.get('target');
      requireValue(can(user, 'runtime') && target && visible(user, target), 'insufficient_scope', 403);
      const node = this.ctx.devicesView().devices.find(d => d.id === target);
      const dsh = node?.profiles?.find(p => p.name === 'dsh');
      requireValue(node && url.searchParams.get('agent') === 'dsh', 'invalid_targets');
      const state = !node.online ? 'offline' : !dsh ? 'unavailable' :
        !dsh.available ? 'pairing_required' : await this.ctx.dshReadiness(target);
      requireValue(current(user, db), 'grant_expired', 403);
      return reply({ state });
    }
    if (section === 'runtime' && get && !key) {
      const view = runtimeView(user, this.ctx);
      requireValue(view, 'insufficient_scope', 403);
      return reply({ ...view, autoApproval: approvalFor(db, user) });
    }
    if (section === 'plans' && !key && post) {
      const auto =
        !body.template &&
        typeof body.goal === 'string' &&
        body.goal.trim() &&
        can(user, 'runtime') &&
        (!admin || runtimeView(user, this.ctx)?.planner) &&
        !migrationIntent(body.goal) &&
        (body.planner ||
          body.sessionId ||
          body.fileId ||
          body.steps ||
          !/^(?:帮我)?(?:做一次)?(?:三端晨检|硬件巡检)[。！! ]*$/.test(body.goal.trim()));
      if (body.template === 'runtime' || auto) return reply(await this.runtime.preview(body, user));
      return reply(buildPlan(body, user, db, this.ctx));
    }
    if (section === 'workflows') {
      if (get && key && action === 'wait') {
        const data = await this.flows.wait(key, user, url.searchParams, res);
        if (!res.destroyed) return reply(data);
        return;
      }
      if (get && !action) {
        if (key) {
          const job = this.flows.get(key, user);
          return reply(ownThread(job, user, db) ? { ...job, canContinue: true } : job);
        }
        const offset = Number(url.searchParams.get('offset') || '0');
        const limit = Number(url.searchParams.get('limit') || '80');
        requireValue(
          Number.isSafeInteger(offset) &&
            offset >= 0 &&
            Number.isInteger(limit) &&
            limit >= 1 &&
            limit <= 100,
          'invalid_page'
        );
        const items = this.flows.list(user, offset, limit + 1);
        return reply({ items: items.slice(0, limit), offset, limit, hasMore: items.length > limit });
      }
      if (post && !key) {
        const { job, duplicate } = this.flows.create(body, user);
        return reply(job, duplicate ? 200 : 201);
      }
      if (post && key && action) return reply(this.flows.decide(key, action, body, user));
    }
    if (section === 'notices' && key && action === 'read' && post) {
      const n = db.get('notice', key);
      requireValue(n && sameOwner(user, n), 'not_found', 404);
      return reply(db.save('notice', { ...n, read: true }));
    }
    requireValue(admin, 'insufficient_scope', 403);
    if (section === 'notices' && key && action === 'retry' && post) {
      const n = db.get('notice', key);
      requireValue(this.config.opsWebhookUrl && n?.delivery?.status === 'failed', 'not_retryable', 409);
      db.audit(user.id, 'notice.retry_requested', key);
      this.deliver(n);
      return reply({ id: key, requested: true });
    }
    requireValue(!action, 'not_found', 404);
    if (section === 'approvals' && !key && post) return reply(setApproval(db, body));
    if (section === 'metrics' && !key && get) return reply(this.flows.metrics());
    if (section === 'control' && post && !key) return reply(this.setPause(body.paused));
    if (section === 'revoke' && post && !key) return reply(this.revoke(body.deviceId));
    if (section === 'memory') {
      const q = (url.searchParams.get('q') || '').slice(0, 200).toLowerCase();
      if (!key && get)
        return reply({
          items: db
            .list('memory')
            .filter((m) => [m.title, m.text, m.source, m.space].join(' ').toLowerCase().includes(q)),
        });
      if (!key && post) return reply(db.remember(body), 201);
      if (key && method === 'PUT') return reply(db.remember(body, key));
      if (key && method === 'DELETE')
        return reply(db.forget('memory', key, Number(url.searchParams.get('revision'))));
    }
    if (section === 'grants') {
      if (!key && post)
        return reply(
          db.issue({ ...body, policy: policyFor(body.policy, this.ctx.devicesView().devices) }),
          201
        );
      if (key && method === 'PUT')
        return reply(changePolicy(db, this.flows, this.ctx.devicesView().devices, key, body));
    }
    if (!key && section === 'rules' && post) return reply(this.rule(body), 201);
    if (key && method === 'DELETE' && ['grants', 'rules'].includes(section)) {
      const removed = db.forget(section.slice(0, -1), key);
      if (section === 'grants') {
        db.remove('approvalMode', key);
        this.flows.revokeOwner(key);
      }
      return reply(removed);
    }
    requireValue(false, 'not_found', 404);
  }
}
