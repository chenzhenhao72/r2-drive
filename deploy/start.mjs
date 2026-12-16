// Construct the database URL in memory: never log credentials or pass them in argv.
const password = process.env.APP_DATABASE_PASSWORD;
if (!password) {
  console.error('缺少数据库应用账号配置');
  process.exit(1);
}
const url = new URL('postgresql://self_storage@db:5432/self_storage');
url.password = password;
process.env.DATABASE_URL = url.toString();
delete process.env.APP_DATABASE_PASSWORD;
await import('../server/dist/index.js');
