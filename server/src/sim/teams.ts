// Squads for the demo match. The default is fictional (so tests and the original simulator never
// depend on real people); a recorded real match swaps in its own squads via setSquads().
export interface Team {
  name: string;
  short: string;
  players: string[]; // batting order
  /** Who bowls. The fictional sides use the last five of the order. */
  bowlers?: string[];
}

export const FICTIONAL_TEAMS: [Team, Team] = [
  {
    name: 'Mumbai Mavericks',
    short: 'MUM',
    players: ['Arjun Mehta', 'Rohan Iyer', 'Kabir Desai', 'Vikram Rao', 'Siddharth Nair', 'Aditya Kulkarni', 'Neel Patil', 'Harsh Joshi', 'Imran Sheikh', 'Dev Malhotra', 'Yash Thakur'],
  },
  {
    name: 'Chennai Chargers',
    short: 'CHE',
    players: ['Karthik Raman', 'Pranav Subramaniam', 'Sai Krishnan', 'Vasanth Anand', 'Ashok Murali', 'Rahul Venkat', 'Gautham Iyengar', 'Naveen Selvam', 'Dinesh Balaji', 'Aravind Kumar', 'Suresh Pillai'],
  },
];

/** The fictional squads (kept as a named export for the simulator engine's defaults). */
export const TEAMS = FICTIONAL_TEAMS;

let current: [Team, Team] = FICTIONAL_TEAMS;

/** The squads of the match being played right now. */
export const squads = (): [Team, Team] => current;
export const setSquads = (t: [Team, Team]) => {
  current = t;
};
export const allPlayers = () => current.flatMap((t) => t.players);
export const teamOf = (player: string) => current.find((t) => t.players.includes(player)) ?? null;
export const otherTeamName = (team: string) => (current[0].name === team ? current[1].name : current[0].name);

export const bowlersOf = (team: Team) => team.bowlers ?? team.players.slice(-5);
