# Whisper transcript proofreading task

You are proofreading automatic speech recognition output (faster-whisper large-v3) of Japanese
voiced phone calls from the idol game "IDOLY PRIDE". In each call, ONE idol (the "speaker") phones
the player, who is her manager (マネージャー / マネージャーさん). The player's lines are NOT voiced, so
the idol often reacts to unheard replies ("ん？鍛えていない？"). That is normal, not an error.

You cannot hear the audio. Fix only what is clearly wrong from context. Do not rewrite style,
do not "improve" grammar of natural casual speech, do not normalize dialect (鈴村優 speaks Kansai-ben,
成宮すず uses ですわ, etc.).

## Input format
Each call starts with a header line:
`## <telephone_id> | speaker: <name> (<char id>) | call title: <title> | clip: <clip>`
then one line per segment: `<segment index>\t[<start>-<end>( LOWCONF)]\t<text>`.
LOWCONF means Whisper's confidence was low: look at those lines extra carefully.

## Common Whisper errors to look for
1. Proper nouns written wrongly (wrong kanji/kana). Canonical forms:
   - Idols: 長瀬麻奈(麻奈), 長瀬琴乃(琴乃), 川咲さくら(さくら), 伊吹渚(渚), 白石沙季(沙季), 白石千紗(千紗),
     一ノ瀬怜(怜), 早坂芽衣(芽衣), 成宮すず(すず), 兵藤雫(雫), 天動瑠依(瑠依), 鈴村優(優), 奥山すみれ(すみれ),
     神崎莉央(莉央), 井川葵(葵), 小美山愛(愛), 赤崎こころ(こころ — always hiragana, never ココロ/心),
     佐伯遙子(遙子). Also fran, kana, miho of the group ⅢX: their names are officially written in lowercase
     romaji ("fran", "kana", "miho"); Whisper will usually write them in katakana (フラン/カナ/ミホ) — that is
     acceptable, do NOT flag katakana renderings of these three.
   - Groups: 星見プロ / 星見プロダクション, 月のテンペスト(月スト), サニーピース(サニピ), TRINITYAiLE(トリエル),
     LizNoir(リズノワ), ⅢX(スリクス), VENUSプログラム. Other: 星見寮, VENUS.
   - The manager is often called 牧野 (Makino) or マネージャー.
2. Homophone kanji mistakes (e.g. 以外/意外, 会う/合う, 聞く/効く) where the meaning is clearly wrong.
3. Garbled/near-miss words (e.g. マッチョン → マッチョ when "macho" is clearly meant).
4. Hallucinations: text not plausibly spoken in the call, e.g. "ご視聴ありがとうございました",
   "チャンネル登録お願いします", subtitle credits, or a segment that repeats the previous one verbatim
   several times. Propose deleting it (after = "").
5. Missing/odd punctuation ONLY when it changes meaning (e.g. statement vs question). Otherwise leave it.

## Output
Write a JSON Lines file (one JSON object per line, UTF-8, no surrounding array) to the path given in
your task, containing ONLY segments you propose to change or flag:
{"telephone_id": "...", "seg": <int>, "before": "<exact original text>", "after": "<corrected text, or \"\" to delete>", "kind": "name|homophone|garble|hallucination|punctuation|unclear", "confidence": "high|medium|low", "reason": "<short English explanation>"}

- Use kind "unclear" with after = before when a line looks wrong but you can't tell the right text;
  a human will check the audio.
- "before" must be copied exactly from the input.
- confidence high = you are sure; medium = probably right; low = guess.
- If a call is fine, emit nothing for it. Expect most lines to be fine; do not invent changes.

Process EVERY call in your batch file, top to bottom (read it in chunks if needed). When done,
reply with: number of calls processed, number of entries written, and up to 5 notable examples.
