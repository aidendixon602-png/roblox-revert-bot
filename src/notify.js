// Outbound notifications. Webhooks are only ever sent to the URL the group
// owner configured, and never carry credentials.
import { config } from './config.js';

export async function maybeNotify({ group, alert, incidentId = null, logger }) {
  if (!group.webhookUrl || !group.policy.notifyWebhook) return { skipped: true };
  if (config.demo) return { skipped: true, reason: 'demo mode' };
  const color = { critical: 0xe74c3c, warning: 0xf1c40f, info: 0x3498db }[alert.severity] ?? 0x95a5a6;
  const body = {
    username: 'Revert Bot',
    embeds: [
      {
        title: `[${String(alert.severity).toUpperCase()}] ${alert.title}`,
        description: alert.detail ?? undefined,
        fields: incidentId ? [{ name: 'Incident', value: '#' + incidentId, inline: true }] : undefined,
        color,
        footer: { text: `Group ${group.id}${group.name ? ` · ${group.name}` : ''}` },
        timestamp: new Date().toISOString(),
      },
    ],
  };
  try {
    const res = await fetch(group.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      logger?.warn?.(`Webhook rejected for group ${group.id}: HTTP ${res.status}`);
      return { ok: false, status: res.status };
    }
    return { ok: true };
  } catch (err) {
    logger?.warn?.(`Webhook failed for group ${group.id}: ${err.message}`);
    return { ok: false, error: err.message };
  }
}
