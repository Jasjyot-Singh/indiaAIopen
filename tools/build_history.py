"""Build the India v Pakistan T20I head-to-head archive from Cricsheet data.

Usage:  python tools/build_history.py <path to t20s_male_json.zip> server/src/history/indPak.ts
Data:   https://cricsheet.org/downloads/t20s_male_json.zip (ODC-By 1.0). Every number in the
        archive is computed here from the ball-by-ball files; nothing is typed in by hand.
"""
import json, sys, zipfile
from collections import defaultdict

# Cricsheet abbreviates Indian names; show the names fans know (same spelling as the live match).
FULL = {
    'RG Sharma': 'Rohit Sharma', 'V Kohli': 'Virat Kohli', 'HH Pandya': 'Hardik Pandya', 'JJ Bumrah': 'Jasprit Bumrah',
    'SA Yadav': 'Suryakumar Yadav', 'MS Dhoni': 'MS Dhoni', 'AR Patel': 'Axar Patel', 'RA Jadeja': 'Ravindra Jadeja',
    'B Kumar': 'Bhuvneshwar Kumar', 'S Dube': 'Shivam Dube', 'R Ashwin': 'Ravichandran Ashwin', 'SK Raina': 'Suresh Raina',
    'CV Varun': 'Varun Chakravarthy', 'G Gambhir': 'Gautam Gambhir', 'SV Samson': 'Sanju Samson', 'RR Pant': 'Rishabh Pant',
    'KD Karthik': 'Dinesh Karthik', 'IK Pathan': 'Irfan Pathan', 'AM Rahane': 'Ajinkya Rahane', 'YS Chahal': 'Yuzvendra Chahal',
    'RK Singh': 'Rinku Singh', 'V Sehwag': 'Virender Sehwag', 'RV Uthappa': 'Robin Uthappa', 'S Sreesanth': 'Sreesanth',
    'RP Singh': 'RP Singh', 'I Sharma': 'Ishant Sharma', 'AB Dinda': 'Ashok Dinda', 'S Dhawan': 'Shikhar Dhawan',
    'A Nehra': 'Ashish Nehra', 'V Suryavanshi': 'Vaibhav Suryavanshi', 'SS Iyer': 'Shreyas Iyer', 'DJ Hooda': 'Deepak Hooda',
    'AB Agarkar': 'Ajit Agarkar', 'YK Pathan': 'Yusuf Pathan', 'Z Khan': 'Zaheer Khan', 'L Balaji': 'Lakshmipathy Balaji',
    'A Mishra': 'Amit Mishra',
}
name = lambda n: FULL.get(n, n)
NOT_BOWLER = {'run out', 'retired hurt', 'retired out', 'obstructing the field'}


def analyse(d, mid):
    info = d['info']
    out = info['outcome']
    if 'winner' in out:
        by = out['by']
        margin = f"{by['runs']} runs" if 'runs' in by else f"{by['wickets']} wickets"
        result = f"{out['winner']} won by {margin}"
        winner = out['winner']
    else:
        winner = out.get('bowl_out') or out.get('eliminator')
        result = f"Match tied ({winner} won the bowl-out)" if winner else 'No result'
        margin = 'tie'
    ev = info.get('event', {})
    innings = []
    players = defaultdict(lambda: {'team': '', 'bat': None, 'bowl': None})
    for inn in d['innings']:
        if inn.get('super_over'):
            continue
        team = inn['team']
        bowl_team = next(t for t in info['teams'] if t != team)
        overs, fow, parts, bats, bowls = [], [], [], {}, {}
        runs = wkts = legal = fours = sixes = dots = extras = 0
        wtypes = defaultdict(int)
        p_runs = p_balls = 0
        p_pair = None
        for o in inn['overs']:
            o_runs = o_wk = 0
            for dl in o['deliveries']:
                bat, bwl, ns = name(dl['batter']), name(dl['bowler']), name(dl['non_striker'])
                pair = tuple(sorted((bat, ns)))
                if p_pair is None:
                    p_pair = pair
                r = dl['runs']
                ex = dl.get('extras', {})
                wide, nb = 'wides' in ex, 'noballs' in ex
                is_legal = not wide and not nb
                b = bats.setdefault(bat, {'name': bat, 'runs': 0, 'balls': 0, 'fours': 0, 'sixes': 0, 'out': None})
                b['runs'] += r['batter']
                if not wide:
                    b['balls'] += 1
                if r['batter'] == 4 and not r.get('non_boundary'):
                    b['fours'] += 1; fours += 1
                if r['batter'] == 6:
                    b['sixes'] += 1; sixes += 1
                bw = bowls.setdefault(bwl, {'name': bwl, 'balls': 0, 'runs': 0, 'wickets': 0, 'dots': 0})
                conceded = r['batter'] + ex.get('wides', 0) + ex.get('noballs', 0)
                bw['runs'] += conceded
                if is_legal:
                    bw['balls'] += 1; legal += 1
                    if r['total'] == 0:
                        bw['dots'] += 1; dots += 1
                runs += r['total']; o_runs += r['total']; extras += r['extras']
                p_runs += r['total']; p_balls += 1 if is_legal else 0
                for w in dl.get('wickets', []):
                    wkts += 1; o_wk += 1
                    kind = w['kind']; wtypes[kind] += 1
                    out_name = name(w['player_out'])
                    if out_name in bats:
                        bats[out_name]['out'] = kind
                    else:
                        bats[out_name] = {'name': out_name, 'runs': 0, 'balls': 0, 'fours': 0, 'sixes': 0, 'out': kind}
                    if kind not in NOT_BOWLER:
                        bw['wickets'] += 1
                    fow.append({'wicket': wkts, 'runs': runs, 'over': f"{legal // 6}.{legal % 6}", 'player': out_name})
                    parts.append({'runs': p_runs, 'balls': p_balls, 'batters': list(p_pair)})
                    p_runs = p_balls = 0
                    p_pair = None
            overs.append({'runs': o_runs, 'wickets': o_wk})
        if p_balls or p_runs:
            parts.append({'runs': p_runs, 'balls': p_balls, 'batters': list(p_pair or ())})
        phase = lambda a, b: sum(x['runs'] for x in overs[a:b])
        top_bat = sorted(bats.values(), key=lambda x: (-x['runs'], x['balls']))[:3]
        top_bowl = sorted(bowls.values(), key=lambda x: (-x['wickets'], x['runs']))[:3]
        innings.append({
            'team': team, 'runs': runs, 'wickets': wkts, 'overs': f"{legal // 6}.{legal % 6}" if legal % 6 else f"{legal // 6}",
            'balls': legal, 'extras': extras, 'fours': fours, 'sixes': sixes, 'dots': dots,
            'powerplay': phase(0, 6), 'middle': phase(6, 15), 'death': phase(15, 20),
            'overRuns': [x['runs'] for x in overs], 'overWickets': [x['wickets'] for x in overs],
            'fow': fow, 'partnerships': parts, 'wicketTypes': dict(wtypes),
            'topBatters': [{k: v for k, v in x.items()} for x in top_bat],
            'topBowlers': [{'name': x['name'], 'overs': f"{x['balls'] // 6}.{x['balls'] % 6}" if x['balls'] % 6 else f"{x['balls'] // 6}", 'runs': x['runs'], 'wickets': x['wickets']} for x in top_bowl],
        })
        for x in bats.values():
            p = players[x['name']]; p['team'] = team
            p['bat'] = x
        for x in bowls.values():
            p = players[x['name']]; p['team'] = bowl_team
            p['bowl'] = x
    for t, ps in info['players'].items():
        for p in ps:
            players[name(p)]['team'] = t
    pom = [name(x) for x in info.get('player_of_match', [])]
    return {
        'id': mid, 'date': info['dates'][0], 'event': ev.get('name', ''), 'stage': ev.get('stage') or (f"Match {ev['match_number']}" if ev.get('match_number') else ''),
        'venue': info.get('venue', ''), 'city': info.get('city', ''),
        'toss': f"{info['toss']['winner']} won the toss and chose to {info['toss']['decision']}",
        'result': result, 'winner': winner, 'margin': margin, 'playerOfMatch': pom, 'innings': innings,
    }, players


def main(zpath, out):
    z = zipfile.ZipFile(zpath)
    matches, career = [], {}
    for n in z.namelist():
        if not n.endswith('.json'):
            continue
        d = json.loads(z.read(n))
        if set(d['info']['teams']) != {'India', 'Pakistan'}:
            continue
        m, players = analyse(d, n[:-5])
        matches.append(m)
        for pname, p in players.items():
            c = career.setdefault(pname, {'name': pname, 'team': p['team'], 'matches': 0,
                                          'bat': {'innings': 0, 'runs': 0, 'balls': 0, 'fours': 0, 'sixes': 0, 'notOuts': 0, 'highest': 0, 'fifties': 0},
                                          'bowl': {'innings': 0, 'balls': 0, 'runs': 0, 'wickets': 0, 'best': [0, 0]}})
            c['matches'] += 1
            b = p['bat']
            if b:
                cb = c['bat']; cb['innings'] += 1; cb['runs'] += b['runs']; cb['balls'] += b['balls']; cb['fours'] += b['fours']; cb['sixes'] += b['sixes']
                cb['notOuts'] += 0 if b['out'] else 1; cb['highest'] = max(cb['highest'], b['runs']); cb['fifties'] += 1 if b['runs'] >= 50 else 0
            w = p['bowl']
            if w:
                cw = c['bowl']; cw['innings'] += 1; cw['balls'] += w['balls']; cw['runs'] += w['runs']; cw['wickets'] += w['wickets']
                if (w['wickets'], -w['runs']) > (cw['best'][0], -cw['best'][1]) or cw['best'] == [0, 0]:
                    cw['best'] = [w['wickets'], w['runs']]
    matches.sort(key=lambda m: m['date'])
    data = {
        'source': 'Cricsheet (cricsheet.org), men\'s T20 internationals, ODC-By 1.0',
        'teams': ['India', 'Pakistan'],
        'matches': matches,
        'players': sorted(career.values(), key=lambda c: -c['bat']['runs']),
    }
    with open(out, 'w', encoding='utf-8') as f:
        f.write('// Generated by tools/build_history.py from Cricsheet ball-by-ball data. Do not edit by hand.\n')
        f.write('/* eslint-disable */\n')
        f.write('export const IND_PAK_HISTORY = ' + json.dumps(data, ensure_ascii=False, separators=(',', ':')) + ' as const;\n')
    print(len(matches), 'matches,', len(career), 'players ->', out)


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
