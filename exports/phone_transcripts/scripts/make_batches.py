import json, glob, sqlite3, sys, os, collections
src, db, out = sys.argv[1:4]
con = sqlite3.connect(db)
names = dict(con.execute("select entity_id,label from entities where entity_type='character'"))
titles = dict(con.execute("select record_id,original_text from translation_units where scope_type='telephone' and field_path='name'"))
by_char = collections.defaultdict(list)
for f in sorted(glob.glob(src + '/*.json')):
    d = json.load(open(f)); by_char[d['character_id']].append(d)
chars = sorted(by_char, key=lambda c: -sum(len(x['segments']) for x in by_char[c]))
# greedy balance into 7 batches by segment count
bins = [[0, []] for _ in range(7)]
for c in chars:
    b = min(bins, key=lambda x: x[0]); b[0] += sum(len(x['segments']) for x in by_char[c]); b[1].append(c)
for i, (n, cs) in enumerate(bins, 1):
    lines = []
    for c in cs:
        for d in sorted(by_char[c], key=lambda x: x['audio_clip_name']):
            lines.append(f"## {d['telephone_id']} | speaker: {names.get(c, c)} ({c}) | call title: {titles.get(d['telephone_id'], '')} | clip: {d['audio_clip_name']}")
            for j, s in enumerate(d['segments']):
                flag = ' LOWCONF' if s['avg_logprob'] < -0.5 or s['no_speech_prob'] > 0.6 else ''
                lines.append(f"{j}\t[{s['start']:.1f}-{s['end']:.1f}{flag}]\t{s['text']}")
            lines.append('')
    open(f"{out}/batch{i}.txt", 'w').write('\n'.join(lines))
    print(f"batch{i}: {n} segs, chars={','.join(cs)}")
