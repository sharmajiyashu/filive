import dotenv from 'dotenv';
import path from 'path';
import dns from 'node:dns';

dns.setDefaultResultOrder('ipv4first');
try {
  dns.setServers(['8.8.8.8', '8.8.4.4']);
} catch {
  // Ignore DNS override failures on restricted environments
}

dotenv.config({ path: path.join(process.cwd(), '.env') });

function getArgValue(flag: string): string | undefined {
  const prefix = `${flag}=`;
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length).trim() : undefined;
}

const cliMongoUri = getArgValue('--mongo-uri') || process.env.TARGET_MONGODB_URI;
if (cliMongoUri) {
  process.env.MONGODB_URI = cliMongoUri;
}

const CONFIRMED = process.argv.includes('--confirm');
const DRY_RUN = !CONFIRMED || process.argv.includes('--dry-run');

async function main() {
  const { default: createDbConnection } = await import('../api/loaders/db');
  const { default: AppLogger } = await import('../api/loaders/logger');
  const {
    executeUserEconomyReset,
    getEconomyResetPreview,
  } = await import('../services/admin/EconomyResetService');

  try {
    await createDbConnection();

    const preview = await getEconomyResetPreview();

    AppLogger.info(
      `🧹 User Economy Reset${DRY_RUN ? ' [DRY RUN - pass --confirm to apply]' : ' [EXECUTING]'}`
    );
    AppLogger.info(
      `   Users matched (non-admin): ${preview.usersMatched} | Non-zero economy balances: ${preview.usersWithNonZeroEconomy}`
    );
    AppLogger.info(
      `   Logs to clear -> CoinHistory: ${preview.coinHistoryCount}, GatewayOrder: ${preview.gatewayOrderCount}, PayoutRequest: ${preview.payoutRequestCount}`
    );
    AppLogger.info('   Preserved untouched: User accounts/profiles, Story/Posts, Media, Follows, Chats, Settings.');

    if (DRY_RUN) {
      AppLogger.info('ℹ️ Dry run complete. Re-run with --confirm to execute changes.');
      process.exit(0);
    }

    const result = await executeUserEconomyReset();

    AppLogger.info(
      `✅ Reset complete: users modified=${result.usersModified}, CoinHistory deleted=${result.coinHistoryDeleted}, GatewayOrder deleted=${result.gatewayOrderDeleted}, PayoutRequest deleted=${result.payoutRequestDeleted}`
    );
    process.exit(0);
  } catch (error) {
    AppLogger.error('❌ User economy reset failed:', error);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}
