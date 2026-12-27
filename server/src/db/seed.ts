import type { Db } from './pool.js';
import { hashPassword } from '../auth/auth.js';
import { squads } from '../sim/teams.js';

export const DEMO_MATCH_ID = 'demo';

export async function seed(
  db: Db,
  opts: { oversPerInnings: number; adminEmail?: string; adminPassword?: string; evaluatorEmail?: string; evaluatorPassword?: string; log?: (m: string) => void },
) {
  const log = opts.log ?? ((m: string) => console.log(`[seed] ${m}`));
  await db.query(
    `INSERT INTO matches (id, title, team_a, team_b, overs_per_innings)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (id) DO UPDATE SET overs_per_innings = EXCLUDED.overs_per_innings, title = EXCLUDED.title, team_a = EXCLUDED.team_a, team_b = EXCLUDED.team_b`,
    [DEMO_MATCH_ID, `${squads()[0].name} vs ${squads()[1].name}`, squads()[0].name, squads()[1].name, opts.oversPerInnings],
  );

  // The owner's admin (private), and optionally a separate evaluator admin whose login is published
  // for graders. Admin powers are bounded (a pause ends in 60 s, one pause per 5 min, speed <= 3 s).
  const admins = [
    { email: opts.adminEmail, password: opts.adminPassword, name: 'Match Admin' },
    { email: opts.evaluatorEmail, password: opts.evaluatorPassword, name: 'Evaluator Admin' },
  ];
  for (const a of admins) {
    if (!a.email || !a.password) continue;
    const email = a.email.trim().toLowerCase();
    const hash = await hashPassword(a.password);
    // Admins exist only through this seed (server env), never through the public signup API.
    await db.query(
      `INSERT INTO users (email, password_hash, name, role) VALUES ($1, $2, $3, 'admin')
       ON CONFLICT (email) DO UPDATE SET role = 'admin', password_hash = EXCLUDED.password_hash`,
      [email, hash, a.name],
    );
    log(`admin ensured: ${email}`);
  }
}
