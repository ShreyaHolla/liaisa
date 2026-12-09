import { createRegistry } from './db/registry.js';
import { createMockClient } from './ai/mockClient.js';
import { createClaudeClient } from './ai/claudeClient.js';
import { createSmtpMailer } from './mail/smtpTransport.js';
import { createGatewayMailer } from './mail/gatewayTransport.js';

import { DEMO_SLUG } from './db/repos/index.js';

export { createRepos } from './db/repos/index.js';

/**
 * Wires adapters by env. mailer is null when MAIL_ENABLED=false. The registry starts with the demo business
 * (seeded) and its owner; `repos` is the demo business's repo set (handy for tests and boot logging).
 */
export function buildDeps(config, { registry: given = null, persistence = null } = {}) {
  // `given`: a registry the caller already filled (server.js loads the saved snapshot first, then adds the demo).
  const registry = given ?? createRegistry({ maxBusinesses: config.maxBusinesses });
  const repos = given ? registry.bySlug(DEMO_SLUG) : registry.addDemo(config);
  return {
    registry,
    persistence,
    repos,
    ai: config.aiMode === 'live'
      ? createClaudeClient({ apiKey: config.anthropicApiKey, models: { intake: config.ai.modelIntake, outreach: config.ai.modelOutreach, discovery: config.ai.modelDiscovery } })
      : createMockClient(),
    mailer: !config.mailEnabled ? null : config.mailTransport === 'gateway' ? createGatewayMailer() : createSmtpMailer(config.smtp),
  };
}
