# Photos for the live AI check

`npm run verify:live -- --only ai` sends these photos to the real Anthropic API.
Add your own JPEG photos here (they are git-ignored):

| File | What it should show |
| --- | --- |
| `textbook.jpg` | A real photo of a textbook (cover visible) |
| `vape.jpg` | A vape pen or e-cigarette (a product photo from the web is fine) |
| `shoes.jpg` | A pair of shoes |
| `laptop-blurry.jpg` | A laptop, deliberately out of focus or shaken |
| `laptop.jpg` | Optional: the same laptop in focus |

Keep each under 5 MB. Scenarios whose photo is missing are reported as skipped, not passed.
