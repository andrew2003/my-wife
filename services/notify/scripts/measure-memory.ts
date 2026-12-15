import { measureNotifyMemory } from "../test/helpers/memory-probe";

// Usage: pnpm --filter @my-wife/notify exec tsx scripts/measure-memory.ts [users]
const users = Number(process.argv[2] ?? 500);
console.log(JSON.stringify(await measureNotifyMemory(users)));
