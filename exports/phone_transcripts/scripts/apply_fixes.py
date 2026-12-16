import json, glob, sys, re, os, collections
src, merged, out = sys.argv[1:4]
os.makedirs(out, exist_ok=True)
m = json.load(open(merged))
# --- orchestrator overrides: index -> new 'after' (None = demote to unclear / keep original)
O = {
 8: 'ただ、ちょうどオフが重なっていたのか、愛とこころに会ってしまって。',
 37: 'もしマネージャーさんも物足りないんでしたら、こころがいっぱい構ってあげましょうか?',
 39: 'もしもしー 千紗ちゃんたちとやった限定ユニット',
 65: None, 86: None, 263: None,
 81: 'メイ、よくネコちゃんと遊んでるから、きっとなつかれると思うにゃー!',
 87: 'その肩たたき券遠慮なく使ってくださいね',
 106: '僕は気にしてないんだけど、愛とこころが怒ってるんだよね。',
 124: '成宮家の令嬢たるもの、しっかりとお返しをするのが務めというもの、 3つプレゼントを用意したので、選ばせて差し上げます。',
 164: '私のでっかいポスターとかグッズが大量に並べられてて、',
 186: 'ほら、一緒に長瀬麻奈の思い出の場所に行ったじゃない?',
 276: 'これもこころちゃんに教えてもらった男性イチコロの電話テクらしいです',
 # unclear lines resolved
 23: 'もう怒髪天をつくことはないでしょう。経過を見てまた報告しますね。',
 35: 'でもアイドルとしての成長につながることならって言質が取れたんです',
 122: '君の名采配に脱…なんだっけ',
 141: '私は今すぐにでも舌鼓を打ちたいというのに。',
 154: 'リクエストのセトリが来た。',
 274: 'つけあがってベタベタされるともっと面倒ですから',
 288: 'えへへ、すみません。誕生日プレゼントが不意打ちだったので、私もお返しにびっくりさせてみました。',
}
for i, e in enumerate(m):
    if i in O:
        e['orchestrator'] = True
        if O[i] is None: e['after'], e['kind'] = e['before'], 'unclear'
        else: e['after'], e['kind'] = O[i], ('name' if e['kind'] == 'unclear' else e['kind'])
    if e['kind'] == 'hallucination': e['after'] = ''
fix = {(e['telephone_id'], e['seg']): e for e in m}
NORM = [(r'ココロ', 'こころ'), (r'(?:リズノア|リズノワ)(?:ー?ル)', 'リズノワール'), (r'リズノア', 'リズノワ'),
        (r'[ツス]キスト', '月スト'), (r'鳴宮|ナルミア', '成宮'), (r'成宮スズ', '成宮すず'),
        (r'長瀬マナ|永瀬マナ', '長瀬麻奈')]
stats = collections.Counter()
for f in sorted(glob.glob(src + '/*.json')):
    d = json.load(open(f)); tid = d['telephone_id']; segs = []
    for i, s in enumerate(d['segments']):
        s = dict(s); raw = s['text']; text = raw; flags = []
        e = fix.get((tid, i))
        if e:
            if e['kind'] == 'unclear': flags.append('check_audio'); s['proofread_note'] = e['reason']; stats['unclear'] += 1
            else: text = e['after']; s['proofread_note'] = e['reason']; stats['fixed:' + e['kind']] += 1
        for pat, rep in NORM:
            text2 = re.sub(pat, rep, text)
            if text2 != text: stats['norm:' + rep] += 1; text = text2
        if text == '': stats['deleted'] += 1; continue
        if s['avg_logprob'] < -0.5 or s['no_speech_prob'] > 0.6: flags.append('low_confidence')
        s['text_raw'] = raw; s['text'] = text; s['flags'] = flags
        segs.append(s)
    d['segments'] = segs; d['proofread'] = 'whisper-proofread-v1'
    json.dump(d, open(os.path.join(out, os.path.basename(f)), 'w'), ensure_ascii=False, indent=2)
print(dict(stats))
