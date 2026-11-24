// Re-export the canonical dialect translator from src/db so build tools and the
// runtime worker share one implementation. (src/db/sqlite-dialect.js is the source.)
export { pgToSqlite } from '../src/db/sqlite-dialect.js';
