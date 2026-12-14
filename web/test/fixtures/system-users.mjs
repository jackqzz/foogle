export const fixtureCredentials = { email: 'admin@example.test', password: 'foogle-demo' };
export const channelCredentials = { email: 'channel@example.test', password: 'foogle-scan' };

export async function seedFixtureUsers() {
  const { createUser, ensureBootstrapAdmin } = await import('../../../src/store.js');
  const { user: admin } = await ensureBootstrapAdmin();
  const { user: channel, error } = await createUser({ ...channelCredentials, role: 'channel' });
  if (!channel) throw new Error(error || 'Failed to create fixture channel');
  return { admin, channel };
}
