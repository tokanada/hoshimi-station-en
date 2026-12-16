# Translation Notes

## Top-priority principles

- The authoritative sources are `GLOSSARY.md` (in this folder). Follow existing translations for the same term.
- The official English release is poor quality. Use it only as a hint to disambiguate a term; never copy it verbatim.
- The same sentence, card name, skill name, story title, message, or home line can repeat in several places, so check linked entries together.
- Quality bar: natural, faithful, in-character English. Keep bubbles tight (one UI line where possible).

## Hard format rules (enforced by the quality gate)

Breaking these corrupts the game or fails the save.

- No Japanese kana or kanji may remain in the translation.
- Never introduce these sequences: `[`, `]`, ` name=`, ` clip=`, ` hide=`, ` thumbnial=`.
- `{user}` is kept exactly, with the same count as the source.
- Full-width （ ） are kept only when the source line is entirely wrapped in （…） (gray bubble). Never add them elsewhere.
- Narration lines (`――` at the start) keep the leading `――` (two U+2015 dashes) exactly, followed by English. Mid-sentence `――` becomes `--`.
- No trailing spaces.
- Never translate a speaker name into the dialogue. Speaker names follow the character list in `GLOSSARY.md`.

## Control codes and line breaks

- `\n` is a control code that becomes a real line break in game. Write real line breaks (Enter) instead of the literal `\n`; the app converts them. Keep the same number of line breaks as the source, placed at a sensible point in the English. (The validator's line-break count check is currently off; set `GATE_LINE_BREAKS=1` to re-enable it.)
- Never delete or translate placeholders such as `{user}` and `{threshold}`.
- Every placeholder in the source must appear in the translation the same number of times.
- English has no particles, so the Korean auto-particle markers do not apply. Leave `{user}` as it stands.

## `{user}` handling

- Keep the honorific the source uses, romanized as a hyphenated suffix: `{user}さん` -> `{user}-san`, `{user}くん` / `{user}君` -> `{user}-kun`, `{user}ちゃん` -> `{user}-chan`, `{user}様` -> `{user}-sama`.
- Drop the suffix only when the source has no honorific: `{user}` alone stays `{user}`.
- Write it with a hyphen and no space (`{user}-san`, never `{user} san` or `{user}san`).
- The player is the Manager / Producer. `マネージャーさん` -> `Manager`.

## Punctuation map

| Japanese | English |
| --- | --- |
| 、 | `,` |
| 。 | `.` |
| ！ | `!` |
| ？ | `?` |
| ！？ | `?!` |
| ： | `:` |
| ； | `;` |
| ～ / 〜 | `~` |
| …… / … | `...` |
| 「」 / 『』 | `"` (nested quotes use `'single'`) |
| full-width space | one ASCII space |

- Use ASCII quotes and apostrophes. Convert full-width letters and digits to ASCII.
- Keep `♪` and `♡`.
- Drawled `ー` in dialogue: render naturally (stretched vowel or `~`).
- 26時 style times: `26:00`. 万円 amounts: `¥10,000` style.
- Lyrics: light poetic license is fine, but keep the line-break count.

## Honorifics

- Honorifics are romanized and kept (-san, -chan, -kun, -sama). Do not convert them to Mr./Ms. or older-sister terms.
- First names between close peers; `Lastname-san` where the Japanese uses family name + さん.
- Check linked stories/messages when the form of address is ambiguous.

### Sibling terms

Sibling romaji is **source-gated**. Use it only when the Japanese original actually contains that form:

| Japanese | English |
| --- | --- |
| `お兄ちゃん` | `Onii-chan` |
| `お姉ちゃん` | `Onee-chan` |
| `お兄さん` | `Onii-san` |
| `お姉さん` | `Onee-san` |
| `お兄様` | `Onii-sama` |
| `お姉様` | `Onee-sama` |
| `妹` | `Imouto` |
| `弟` | `Otouto` |

- Prolonged or dialect spellings of the gated forms (`お姉ちゃ～ん`, `おねえちゃーん`, `おにいちゃん`) use the same `-chan` mapping; do not switch them to `-san`.
- Do not infer these from the English or from the relationship alone.
- `兄` stays "older brother" / "big brother"; `姉` stays "older sister" / "big sister". Do not convert `兄` / `姉` to romaji.
- Never use `Onee-chan` for `妹` or `Onii-chan` for `弟`.
- `姉妹` -> "sisters"; `兄妹` -> "siblings"; `兄弟` -> "brothers/siblings"; `弟子` -> "disciple". Keep these compounds and the `SISTERS` brand in natural English; `姉妹ユニット` stays "sister unit".
- Role and metaphor uses still take the romaji: `妹キャラ` -> "Imouto character", `妹系` -> "Imouto type", `お姉ちゃん力` -> "Onee-chan power", `お姉さん力` -> "Onee-san power", `お姉さん枠` -> "Onee-san slot/role".
- Use English plurals for plural sibling terms: `お兄ちゃん達` -> "Onii-chans", `お姉ちゃん達` -> "Onee-chans", `お兄さん達` -> "Onii-sans", `お姉さん達` -> "Onee-sans", `妹達` -> "Imoutos", `弟達` -> "Otoutos".
- Third-person and narration references use the same mapping: "Mei has an imouto."
- In mixed sibling lists, map each sibling form: `兄貴も、僕も、弟も` -> "My onii-chan, me, and my otouto."
- If `お姉ちゃん` / `お姉さん` refers to a cousin, use `Onee-chan` / `Onee-san` respectively; keep the cousin relation when the source states `従姉妹` (e.g. "my cousin onee-san").
- Capitalize sibling terms only at sentence starts, in title/name/UI fields, after a leading dialogue dash, at a parenthetical sentence start (`（Onee-chan...`), or at the start of a complete quoted sentence.
- Lowercase them mid-sentence: "my onee-chan", "your imouto", "my onii-chan's advice". Hyphenated address forms lowercase the term ("Chisa-onee-chan"). After an ellipsis, lowercase by default: "Ah… onee-chan". Capitalized forms in mapping tables and backticked term labels are canonical.
- Saki calls Chisa her `Imouto` when the source uses `妹`; Chisa calls Saki `Onee-chan` / `Onee-san` when the source uses `お姉ちゃん` / `お姉さん`. Rei calls her brother `Onii-chan` / `Onii-san` when the source uses `お兄ちゃん` / `お兄さん`. Sumire uses `Onii-chan` / `Onii-san` and `Onee-chan` / `Onee-san` for older brother/sister figures when the source uses the corresponding form.
- Chisa (`白石千紗`) must render every `お姉ちゃん` or `お姉さん` in her lines as `Onee-chan` or `Onee-san`, even when the current English uses `Saki-chan`, a pronoun, `you`/`your`, or omits the word. If the sister belongs to someone else, use `your onee-chan` / `your onee-san`; for a story character's sister, use `her onee-chan` / `her onee-san` or the appropriate wording.
- Apply the source-gated mapping to every speaker, not only Chisa. For example: Kotono uses `Onee-chan` for Mana; Mana uses `Onee-chan` when referring to herself to Kotono and `Imouto` when referring to Kotono; Saki uses `Imouto` for Chisa and `Onee-chan` when referring to herself to Chisa. If the English currently uses a name, pronoun, or omission, rewrite it to the romaji term rather than leaving the sibling reference out.
- Preserve elongated source forms: `お兄ちゃーん` -> `Onii-chaaan`; `お兄ちゃーーーん` -> `Onii-chaaaaan`; `お姉ちゃーん` -> `Onee-chaaan`. Do not use English stretched spellings like `Big Brotheeeer` or `Big brooo`.

## Story titles, places and choices

- Card / bond story titles: `<EN name> Episode N <subtitle>`, e.g. `Sumire Okuyama Episode 1 In Front of the Vending Machine`.
- Main story titles: `<Arc> Chapter C Episode E <subtitle>`.
- Group story titles: `<Group> Chapter N Episode M <subtitle>`.
- Titles use sentence case with no trailing period.
- Place lines: join the full-width-space-separated segments with ` - `, e.g. `星見プロ　東京事務所廊下　昼` -> `Hoshimi Pro. Tokyo Office Hallway - Day`.
- Choices: a short imperative with no period, e.g. `Buy it` / `Apologize`.

### Place vocabulary

| JP | EN | JP | EN |
| --- | --- | --- | --- |
| 星見プロ | Hoshimi Pro. | 東京寮 | Tokyo Dorm |
| 東京事務所 | Tokyo Office | スタジオ | Studio |
| 屋上 | Rooftop | 通学路 | Road to School |
| 海 / ビーチ | Beach | 海岸通り | Seaside Promenade |
| 温泉 | Hot Springs | オフィス | Office |
| 廊下 | Hallway | 夜 / 昼 / 朝 / 夕方 | Night / Day / Morning / Evening |

## Character names (JP -> EN, Western order)

| JP | EN | JP | EN |
| --- | --- | --- | --- |
| 長瀬琴乃 | Kotono Nagase | 伊吹渚 | Nagisa Ibuki |
| 白石沙季 | Saki Shiraishi | 成宮すず | Suzu Narumiya |
| 早坂芽衣 | Mei Hayasaka | 川咲さくら | Sakura Kawasaki |
| 兵藤雫 | Shizuku Hyodo | 白石千紗 | Chisa Shiraishi |
| 一ノ瀬怜 | Rei Ichinose | 佐伯遙子 | Haruko Saeki |
| 天動瑠依 | Rui Tendo | 鈴村優 | Yu Suzumura |
| 奥山すみれ | Sumire Okuyama | 神崎莉央 | Rio Kanzaki |
| 井川葵 | Aoi Igawa | 小美山愛 | Ai Komiyama |
| 赤崎こころ | Kokoro Akazaki | 長瀬麻奈 | Mana Nagase |

- kana, miho and fran stay as-is.
- If nothing is established for a name, romanize the Japanese reading.

### Generic speaker labels

- 一同 = Everyone · 司会者 = Host · ナレーション = Narration · ？？？ = ??? · 犯人役の男性 = Man as the Culprit · 医者 = Doctor · 男子生徒 = Male Student · お客さん = Customer.

## Group and company names

- 星見プロダクション = `Hoshimi Productions` (formal); short form `Hoshimi Pro.` (never `Hoshimi Prod`); plural short form `Hoshimi Pros`.
- サニーピース = `Sunny Peace`; short form サニピー / サニピ = `SunnyP`.
- 月のテンペスト = `Tsuki no Tempest`; short form 月スト = `Tsukisto`.
- トリエル = `TriAile` (formal: `TRINITYAiLE`).
- リズノワ = `LizNoir` (one word).
- スリクス / ⅢX = `IIIX` (never Slix, Srikus or Sleek).
- Pick the long or short form according to what the Japanese line uses.

## Character ages

Use this table when judging register and address.

- 24: miho
- 22: Rio Kanzaki, fran, Manager (Makino Kohei, user), Mana Nagase (19 at time of death)
- 20: Haruko Saeki, kana
- 18: Saki Shiraishi, Rei Ichinose
- 17: Kotono Nagase, Nagisa Ibuki, Rui Tendo, Chisa Shiraishi, Sakura Kawasaki, Aoi Igawa
- 16: Ai Komiyama, Yu Suzumura, Shizuku Hyodo, Mei Hayasaka
- 15: Sumire Okuyama, Suzu Narumiya
- 14: Kokoro Akazaki

## Character voices

Keep each character's voice consistent across lines.

| Character | Voice |
|---|---|
| Kouhei Makino (Manager) | earnest, supportive and grounded; calm, respectful reliability, never imposing decisions or stealing the spotlight. |
| Kotono Nagase | disciplined, proud and emotionally reserved; strict and polite, but easily stammers or gets flustered when praised or teased. |
| Nagisa Ibuki | warm, deeply affectionate and perceptive; gentle, excitable, caring tone, often fixating romantically on friendships and memories. |
| Saki Shiraishi | diligent, polite honor student and caretaker; methodical and practical, earnest and analytical, awkward around spontaneous or casual topics. |
| Suzu Narumiya | haughty, theatrical ojou-sama; flamboyant aristocratic phrasing (desu wa, gokigenyou) rendered as refined noble-lady diction, yet crumbles into childish panic and poutiness when teased or ignored. When she addresses others, follow the source's form of address. |
| Mei Hayasaka | spontaneous, high-energy and affectionately transparent; breezy, playful, run-on style full of informal warmth, cat sounds and immediate honesty. |
| Sakura Kawasaki | cheerful, intuitive and radiant; infectious, sunny excitement, heart worn openly on her sleeve, prioritizes shared joy. |
| Shizuku Hyodo | soft-spoken, hesitant and melancholic at a glance; quiet and reserved, but rapidly becomes passionate, knowledgeable and intense about idols or special interests. |
| Chisa Shiraishi | shy, timid and soft-spoken; stammers and second-guesses herself, yet shows earnest courage, quiet resolve and a surprising love for horror. |
| Rei Ichinose | stoic, formal, strictly composed traditional dancer; sharp technical discipline and dignified restraint, cutely flustered when praised personally. |
| Haruko Saeki | reassuring, gentle, mature big-sister figure; seasoned warmth, self-deprecating humor about her age/veteran status, persistent kindness. |
| Rui Tendo | decisive, aloof and proudly uncompromising; concise, commanding, regal declarations, abruptly flustered and defensive when expressing private affection. |
| Yu Suzumura | shrewd, teasing and effortlessly charming; smooth, playful Kansai/Kyoto-flavored speech with a relaxed, calculating demeanor, rendered as playful English, not a regional dialect. |
| Sumire Okuyama | bright, polite former child actress; cute, bouncy and deferential, balancing seasoned professional manners with earnest youthful innocence. |
| Rio Kanzaki | fierce, uncompromising perfectionist; razor-sharp authority, competitive pride, and aloof tsundere awkwardness when caught caring for others. |
| Aoi Igawa | cool, laconic and deadpan; speaks sparingly with dry, unbothered directness, playfully teasing while keeping an unflappable exterior. |
| Ai Komiyama | earnest, anxious and deeply loyal; self-conscious hesitance and humble politeness, always trying her hardest while fretting over her adequacy. |
| Kokoro Akazaki | mischievous, provocative and media-savvy; bratty, performatively cute, sharp-tongued phrasing, constantly teasing and pushing buttons for a reaction. |
| fran | glamorous, haughty, transaction-minded fashion diva; haughty international confidence, sharp entitlement and dramatic flair, defensive about her mundane background. |
| miho | austere, razor-sharp, uncompromising veteran; clipped, strictly professional, no-nonsense cadence valuing pragmatism over sentimentality. |
| kana | bratty, sharp-tongued and calculating; shifts rapidly between an exaggeratedly sugary public idol persona and cynical, venomous, manipulative private speech (casual register, polite register for sarcasm). |
| Mana Nagase | charismatic, effortless and radiant; breezy, natural confidence and teasing warmth, disarmingly direct, makes anyone smile. |

### Sumire's dialect

Sumire is from Yamagata. Render her rural gentleness as soft, warm, plain English, never Scots or any other region-locked slang.

- Never use: `ye`, `ken`, `birl`, `braw`, `chuffed`, `lass`, `wee` (as dialect), `dinna`, `aint`, `laddie`, `bonnie`.
- Examples: `もう~！びっくりしちゃった~！` -> `Oh! You gave me such a fright!`; the manager's echo `ちゃ？` -> `Hm?` or `A fright?`; `それ、すごく恥ずかしいよ~！` -> `That's so embarrassing!`.

## Before saving

- Check that control codes and placeholders from the source are still present.
- For card stories, also check the card name, skill names, messages, home lines, and Story/MasterDB titles.
- Check that wording matches existing translations.
