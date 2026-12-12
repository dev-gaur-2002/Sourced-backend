import { attachDatabasePool } from "@vercel/functions";
import pg from "pg";

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  // Supabase signs its database certificates with its own CA. Without it the connection fails:
  // there is no unverified fallback. (An sslmode in DATABASE_URL would override this, so leave it out.)
  ssl: { ca: process.env.DATABASE_CA_CERT },
});
// On Vercel, closes idle connections before the function is suspended. Does nothing anywhere else.
attachDatabasePool(pool);
// The pooler can drop idle connections. Unhandled, that error crashes the process; the pool reconnects by itself.
pool.on("error", (e) => console.error("idle database connection closed:", e.message));

/**
 * Run fn in a transaction, as userId: sets app.user_id for this transaction only, which is what the
 * RLS policies check. Every query on user data goes through here.
 */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>, userId: string): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("select set_config('app.user_id', $1, true)", [userId]);
    const result = await fn(c);
    await c.query("commit");
    return result;
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
}
