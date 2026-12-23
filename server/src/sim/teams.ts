// Fictional squads. Using invented players means the LLM has no real-world
// statistics to "remember", so any number it states must come from our data.
export interface Team {
  name: string;
  short: string;
  players: string[]; // batting order; the last five bowl
}

export const TEAMS: [Team, Team] = [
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

export const bowlersOf = (team: Team) => team.players.slice(-5);
