import json, glob, sys, collections
src, fixdir = sys.argv[1:3]
segs = {}
for f in glob.glob(src + '/*.json'):
    d = json.load(open(f)); segs[d['telephone_id']] = [s['text'] for s in d['segments']]
ok, bad = [], []
for f in sorted(glob.glob(fixdir + '/batch*.jsonl')):
    for n, line in enumerate(open(f), 1):
        line = line.strip()
        if not line: continue
        try: e = json.loads(line)
        except Exception as ex: bad.append((f, n, 'json', str(ex))); continue
        t, i = e.get('telephone_id'), e.get('seg')
        if t not in segs or not isinstance(i, int) or not 0 <= i < len(segs[t]):
            bad.append((f, n, 'ref', f'{t}#{i}')); continue
        if e.get('before') != segs[t][i]:
            bad.append((f, n, 'before-mismatch', f'{t}#{i}')); continue
        ok.append(e)
print('valid', len(ok), 'invalid', len(bad))
for b in bad[:15]: print(' ', b)
print(collections.Counter((e.get('kind'), e.get('confidence')) for e in ok).most_common())
json.dump(ok, open(fixdir + '/merged.json', 'w'), ensure_ascii=False, indent=1)
