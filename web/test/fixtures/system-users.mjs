export const fixtureCredentials = { email: 'admin@example.test', password: 'foogle-demo' };
export const channelCredentials = { email: 'channel@example.test', password: 'foogle-scan' };

export async function seedFixtureUsers() {
  const { createUser, ensureBootstrapAdmin } = await import('../../../src/store.js');
  const { user: admin } = await ensureBootstrapAdmin();
  const { user: channel, error } = await createUser({ ...channelCredentials, role: 'channel' });
  if (!channel) throw new Error(error || 'Failed to create fixture channel');
  return { admin, channel };
}

export async function seedDemoUsers() {
  const { createUser } = await import('../../../src/store.js');
  const users = await seedFixtureUsers();
  for (const [key, email, role, password] of [
    ['operator', 'operator@example.test', 'admin', fixtureCredentials.password],
    ['east', 'channel.east@example.test', 'channel', channelCredentials.password],
    ['reserve', 'channel.reserve@example.test', 'channel', channelCredentials.password]
  ]) {
    const { user, error } = await createUser({ email, role, password, createdBy: users.admin.id });
    if (!user) throw new Error(error || `Failed to create demo user ${email}`);
    users[key] = user;
  }
  return users;
}
