# Excel reports

Exports are available in three places:

- **Excel Reports** (main menu).
- **Real Estate Leads** and **New Business Leads**: *Export selected*, *Export filtered* and *Export today's leads* on each tab.
- **Dashboard**: *Export Excel*.

## Exports on the Excel Reports page

| Button | What is exported |
|---|---|
| **Export Today's Leads** | Every lead found today (UAE calendar day) |
| **Export Real Estate Leads** | All real estate leads (the business sheet is empty) |
| **Export New Business Leads** | All new business leads (the real estate sheet is empty) |
| **Export All Leads** | Every stored lead |
| **Export Custom Date Range** | The dates you choose, plus any other filters |

For a custom range you choose what the dates mean:

- **by post date**: when the post was published. Posts whose date the platform did not show are not included.
- **by date found**: when LinkProspect found the post.

The other filters are emirate, platform, confidence, verification and *High priority only*. Press the button and choose where to save. An existing file is only replaced if you confirm it in the save dialog. *Show in folder* opens the saved file's location.

## The workbook

The workbook always has five sheets: **Real Estate Leads**, **New Business Openings**, **High Priority Leads**, **Source Summary** and **Search History**.

Both lead sheets start with the same columns, in this order:

| Column | Meaning |
|---|---|
| Lead ID | RE-n (real estate) or NB-n (new business) |
| Date discovered / Time discovered | When LinkProspect found the post (Asia/Dubai) |
| Publication date / Publication time | When the post was published, converted to Asia/Dubai. **Unknown** when the platform did not show it; discovery time is never used instead |
| Publication timezone | e.g. `Asia/Dubai (UTC+04:00)`, or Unknown |
| Platform | Facebook, Instagram, Reddit or Manual import |
| Person or business | The posting account (real estate) or the business name (openings) |
| Category | e.g. *Apartment renter*, *Villa buyer*, *Commercial property seeker*; *Restaurant*, *Café*, *Salon*… |
| Emirate / Area | Only when the post names them |
| Lead details | The requirement, or the announcement text |
| Evidence | The sentence quoted from the post |
| Original post link | A link to the single post (clickable). A group, profile, hashtag or search page is never used instead; if no post link exists the cell says Unknown |
| Confidence | The classifier's confidence (%) |
| Verification status | *Verified – evidence quoted*, *Unverified – needs review* or *Unverified – keyword rules only* |
| Research run ID | AR-n (AI Lead Research) or JOB-n (other discovery runs) |

Each sheet then adds its own detail:

- **Real Estate Leads**: buy or rent, property type, bedrooms, budget, move-in, score, lead status, mentions.
- **New Business Openings**: opening status (*Confirmed new opening*, *Opening soon*, *New branch*, *Possible opening – unverified*), opening date, posted by, website, social profile, score, lead status, mentions.

The other three sheets:

- **High Priority Leads**: the highest-scoring actionable leads of both kinds, with publication date, time and timezone.
- **Source Summary**: for each source, its health, runs, posts, duplicates, qualified leads and errors.
- **Search History**: for each run, its platform, sources, the categories actually searched, counts, status, errors and research run ID.

## Formatting and safety

- Headers are frozen and filterable.
- Dates and times are real Excel date and time cells.
- Links open in the browser.
- Only real, stored leads are exported. An empty period produces empty sheets (headers only).
- Text from posts is always stored as plain text, so a post starting with `=` cannot become a formula.

## Daily automatic reports

- **Daily research:** a saved daily research can name a folder (*AI Lead Research > Save as daily research > Save the day's Excel to*). After you complete that day's run, `LinkProspect-Leads-YYYY-MM-DD.xlsx` is written there.
- **Scheduled discovery:** with *Save an Excel report after each daily run* on (Settings), the same file is written to the configured folder after each scheduled run.
- **Never overwritten:** a second file on the same day gets `-2`, `-3`.
