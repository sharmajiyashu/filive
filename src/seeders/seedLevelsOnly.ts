import dotenv from 'dotenv';
import path from 'path';
import dns from 'node:dns';

dns.setDefaultResultOrder('ipv4first');
try {
  dns.setServers(['8.8.8.8', '8.8.4.4']);
} catch {
  // Ignore
}

dotenv.config({ path: path.join(process.cwd(), '.env') });

const mongoArg = process.argv.find((arg) => arg.startsWith('--mongo-uri='));
if (mongoArg) {
  process.env.MONGODB_URI = mongoArg.slice('--mongo-uri='.length).trim();
}

const MISSING_ONLY = process.argv.includes('--missing-only');

async function main() {
  const { default: createDbConnection } = await import('../api/loaders/db');
  const { seedLevels, seedMissingLevels } = await import('./LevelSeeder');
  const { default: AppLogger } = await import('../api/loaders/logger');

  try {
    await createDbConnection();
    AppLogger.info(
      MISSING_ONLY
        ? '🌱 Seeding missing rich and charm levels only (preserving existing levels)...'
        : '🌱 Seeding rich and charm levels...'
    );
    if (MISSING_ONLY) {
      await seedMissingLevels();
    } else {
      await seedLevels();
    }
    AppLogger.info('🎉 Level seeding finished successfully.');
    process.exit(0);
  } catch (err) {
    AppLogger.error('❌ Failed to seed levels:', err);
    process.exit(1);
  }
}

main();
