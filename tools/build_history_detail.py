"""Per-match detail for the India v Pakistan archive, plus full T20I careers, from Cricsheet.

Usage:  python tools/build_history_detail.py <path to t20s_male_json.zip> server/src/history/indPakDetail.ts
Data:   https://cricsheet.org/downloads/t20s_male_json.zip (ODC-By 1.0). Every number is computed
        here from the ball-by-ball files; nothing is typed in by hand.

Writes two things:
  IND_PAK_DETAIL  for each India v Pakistan T20I: both full scorecards and every highlight
                  (fours, sixes, wickets, fifties, the winning hit), ball by ball.
  CAREERS         for every player who appears in those matches: their whole men's T20I career
                  in Cricsheet (all opponents), keyed by name, aggregated by Cricsheet registry id
                  so two players who share a name are never merged.
"""
import json, sys, zipfile
from collections import defaultdict

sys.path.insert(0, __import__('os').path.dirname(__file__))
from build_history import FULL, NOT_BOWLER  # same display names as the archive and the live match

name = lambda n: FULL.get(n, n)


def overs_str(balls):
    return f"{balls // 6}.{balls % 6}" if balls % 6 else f"{balls // 6}"


def dismissal(w, bowler):
    kind = w['kind']
    fielders = [name(f['name']) for f in w.get('fielders', []) if f.get('name')]
    f = fielders[0] if fielders else ''
    if kind == 'caught':
        return f"c {f} b {bowler}" if f and f != bowler else f"c & b {bowler}"
    if kind == 'caught and bowled':
        return f"c & b {bowler}"
    if kind == 'bowled':
        return f"b {bowler}"
    if kind == 'lbw':
        return f"lbw b {bowler}"
    if kind == 'stumped':
        return f"st {f} b {bowler}"
    if kind == 'run out':
        return f"run out ({f})" if f else 'run out'
    return kind


def detail(d):
    info = d['info']
    out = info['outcome']
    winner = out.get('winner')
    by_wickets = 'wickets' in out.get('by', {})
    cards, events = [], []
    inns = [i for i in d['innings'] if not i.get('super_over')]
    for n_inn, inn in enumerate(inns, start=1):
        team = inn['team']
        bats, bowls = {}, {}
        runs = wkts = legal = 0
        for o in inn['overs']:
            lb = 0  # legal balls so far in this over
            for dl in o['deliveries']:
                bat, bwl = name(dl['batter']), name(dl['bowler'])
                r = dl['runs']
                ex = dl.get('extras', {})
                wide, nb = 'wides' in ex, 'noballs' in ex
                b = bats.setdefault(bat, {'name': bat, 'runs': 0, 'balls': 0, 'fours': 0, 'sixes': 0, 'out': None})
                before = b['runs']
                b['runs'] += r['batter']
                if not wide:
                    b['balls'] += 1
                four = r['batter'] == 4 and not r.get('non_boundary')
                six = r['batter'] == 6
                b['fours'] += four
                b['sixes'] += six
                bw = bowls.setdefault(bwl, {'name': bwl, 'balls': 0, 'runs': 0, 'wickets': 0, 'dots': 0})
                bw['runs'] += r['batter'] + ex.get('wides', 0) + ex.get('noballs', 0)
                if not wide and not nb:
                    bw['balls'] += 1
                    legal += 1
                    lb += 1
                    bw['dots'] += r['total'] == 0
                runs += r['total']
                ball = f"{o['over']}.{lb if not (wide or nb) else lb + 1}"
                base = {'inn': n_inn, 'over': ball, 'team': team, 'batter': bat, 'bowler': bwl, 'runsBat': r['batter']}
                ws = dl.get('wickets', [])
                for w in ws:
                    wkts += 1
                    out_name = name(w['player_out'])
                    text = dismissal(w, bwl)
                    tgt = bats.setdefault(out_name, {'name': out_name, 'runs': 0, 'balls': 0, 'fours': 0, 'sixes': 0, 'out': None})
                    tgt['out'] = text
                    if w['kind'] not in NOT_BOWLER:
                        bw['wickets'] += 1
                    fielders = [name(f['name']) for f in w.get('fielders', []) if f.get('name')]
                    events.append({**base, 'type': 'wicket', 'wicketType': w['kind'], 'playerOut': out_name, 'fielder': fielders[0] if fielders else None,
                                   'dismissal': text, 'score': f"{runs}/{wkts}"})
                if six or four:
                    events.append({**base, 'type': 'six' if six else 'four', 'score': f"{runs}/{wkts}"})
                if before < 50 <= b['runs']:
                    events.append({**base, 'type': 'fifty', 'score': f"{runs}/{wkts}", 'milestone': b['runs'], 'balls': b['balls']})
        last_inn = n_inn == len(inns)
        if last_inn and winner == team and by_wickets and events:
            # The winning hit: the final delivery of the chase.
            o = inn['overs'][-1]
            dl = o['deliveries'][-1]
            events.append({'inn': n_inn, 'over': f"{overs_str(legal)}", 'team': team, 'batter': name(dl['batter']), 'bowler': name(dl['bowler']),
                           'runsBat': dl['runs']['batter'], 'type': 'winning', 'score': f"{runs}/{wkts}"})
        cards.append({
            'team': team, 'runs': runs, 'wickets': wkts, 'overs': overs_str(legal),
            'batting': list(bats.values()),
            'bowling': [{'name': x['name'], 'overs': overs_str(x['balls']), 'balls': x['balls'], 'runs': x['runs'], 'wickets': x['wickets'], 'dots': x['dots']} for x in bowls.values()],
        })
    return {'cards': cards, 'events': events}


def careers(z, wanted_ids):
    """Whole T20I careers for the players whose registry ids are in wanted_ids."""
    c = {}
    for n in z.namelist():
        if not n.endswith('.json'):
            continue
        d = json.loads(z.read(n))
        info = d['info']
        reg = info.get('registry', {}).get('people', {})
        ids_here = {pid for pid in (reg.get(p) for ps in info.get('players', {}).values() for p in ps) if pid in wanted_ids}
        if not ids_here:
            continue
        date = info['dates'][0]
        bat, bowl = defaultdict(lambda: None), defaultdict(lambda: None)
        for inn in d['innings']:
            if inn.get('super_over'):
                continue
            for o in inn['overs']:
                for dl in o['deliveries']:
                    r, ex = dl['runs'], dl.get('extras', {})
                    wide, nb = 'wides' in ex, 'noballs' in ex
                    bid, wid = reg.get(dl['batter']), reg.get(dl['bowler'])
                    if bid in ids_here:
                        b = bat[bid] or {'runs': 0, 'balls': 0, 'fours': 0, 'sixes': 0, 'out': False}
                        bat[bid] = b
                        b['runs'] += r['batter']; b['balls'] += 0 if wide else 1
                        b['fours'] += r['batter'] == 4 and not r.get('non_boundary'); b['sixes'] += r['batter'] == 6
                    if wid in ids_here:
                        w = bowl[wid] or {'balls': 0, 'runs': 0, 'wickets': 0}
                        bowl[wid] = w
                        w['runs'] += r['batter'] + ex.get('wides', 0) + ex.get('noballs', 0)
                        w['balls'] += 0 if (wide or nb) else 1
                    for wk in dl.get('wickets', []):
                        oid = reg.get(wk['player_out'])
                        if oid in ids_here:
                            b = bat[oid] or {'runs': 0, 'balls': 0, 'fours': 0, 'sixes': 0, 'out': False}
                            bat[oid] = b
                            b['out'] = True
                        if wid in ids_here and wk['kind'] not in NOT_BOWLER:
                            bowl[wid]['wickets'] += 1
        for pid in ids_here:
            p = c.setdefault(pid, {'matches': 0, 'from': date, 'to': date,
                                   'bat': {'innings': 0, 'runs': 0, 'balls': 0, 'notOuts': 0, 'highest': 0, 'highestNotOut': False, 'fifties': 0, 'hundreds': 0, 'fours': 0, 'sixes': 0, 'ducks': 0},
                                   'bowl': {'innings': 0, 'balls': 0, 'runs': 0, 'wickets': 0, 'best': [0, 0], 'threeFors': 0}})
            p['matches'] += 1
            p['from'], p['to'] = min(p['from'], date), max(p['to'], date)
            b = bat[pid]
            if b:
                pb = p['bat']
                pb['innings'] += 1; pb['runs'] += b['runs']; pb['balls'] += b['balls']; pb['fours'] += b['fours']; pb['sixes'] += b['sixes']
                pb['notOuts'] += not b['out']
                if b['runs'] > pb['highest'] or (b['runs'] == pb['highest'] and not b['out']):
                    pb['highest'], pb['highestNotOut'] = b['runs'], not b['out']
                pb['hundreds'] += b['runs'] >= 100
                pb['fifties'] += 50 <= b['runs'] < 100
                pb['ducks'] += b['runs'] == 0 and b['out']
            w = bowl[pid]
            if w and w['balls']:
                pw = p['bowl']
                pw['innings'] += 1; pw['balls'] += w['balls']; pw['runs'] += w['runs']; pw['wickets'] += w['wickets']
                pw['threeFors'] += w['wickets'] >= 3
                if (w['wickets'], -w['runs']) > (pw['best'][0], -pw['best'][1]) or pw['best'] == [0, 0]:
                    pw['best'] = [w['wickets'], w['runs']]
    return c


def main(zpath, out):
    z = zipfile.ZipFile(zpath)
    det, ids = {}, {}
    for n in z.namelist():
        if not n.endswith('.json'):
            continue
        d = json.loads(z.read(n))
        if set(d['info']['teams']) != {'India', 'Pakistan'}:
            continue
        det[n[:-5]] = detail(d)
        reg = d['info'].get('registry', {}).get('people', {})
        for ps in d['info']['players'].values():
            for p in ps:
                if reg.get(p):
                    ids[reg[p]] = name(p)
    car = careers(z, set(ids))
    by_name = {ids[pid]: v for pid, v in car.items()}
    with open(out, 'w', encoding='utf-8') as f:
        f.write('// Generated by tools/build_history_detail.py from Cricsheet ball-by-ball data. Do not edit by hand.\n')
        f.write('/* eslint-disable */\n')
        f.write('export const IND_PAK_DETAIL: Record<string, any> = ' + json.dumps(det, ensure_ascii=False, separators=(',', ':')) + ';\n')
        f.write('export const CAREERS: Record<string, any> = ' + json.dumps(by_name, ensure_ascii=False, separators=(',', ':')) + ';\n')
    print(len(det), 'matches,', sum(len(v['events']) for v in det.values()), 'events,', len(by_name), 'careers ->', out)


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
