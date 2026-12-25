import type { Db } from './pool.js';
import { hashPassword } from '../auth/auth.js';
import { squads } from '../sim/teams.js';

export const DEMO_MATCH_ID = 'demo';

export async function seed(db: Db, opts: { oversPerInnings: number; adminEmail?: string; adminPassword?: string; log?: (m: string) => void }) {
  const log = opts.log ?? ((m: string) => console.log(`[seed] ${m}`));
  await db.query(
    `INSERT INTO matches (id, title, team_a, team_b, overs_per_innings)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (id) DO UPDATE SET overs_per_innings = EXCLUDED.overs_per_innings, title = EXCLUDED.title, team_a = EXCLUDED.team_a, team_b = EXCLUDED.team_b`,
    [DEMO_MATCH_ID, `${squads()[0].name} vs ${squads()[1].name}`, squads()[0].name, squads()[1].name, opts.oversPerInnings],
  );

  if (opts.adminEmail && opts.adminPassword) {
    const email = opts.adminEmail.trim().toLowerCase();
    const hash = await hashPassword(opts.adminPassword);
    // Admins exist only through this seed (server env), never through the public signup API.
    await db.query(
      `INSERT INTO users (email, password_hash, name, role) VALUES ($1, $2, 'Match Admin', 'admin')
       ON CONFLICT (email) DO UPDATE SET role = 'admin', password_hash = EXCLUDED.password_hash`,
      [email, hash],
    );
    log(`admin ensured: ${email}`);
  }
}
