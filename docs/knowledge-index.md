# Knowledge index (`index-knowledge`)

UB serves a few curated document corpora that no other service holds (UB
ARCHITECTURE-DECISIONS D49, gcp-universal-backend#277). The first is the HR
handbook. This job keeps UB's index of a corpus current: `knowledge_documents`
(one row per file) and `knowledge_chunks` (its passages, with pgvector
embeddings). UB serves search over them to holders of the `knowledge_reader`
grant.

## What a run does

1. Lists the shared drive's folders and files as the `drive` bot user (D7).
2. Keeps the corpus's files (`src/knowledge/corpus.ts`):
   - files at any depth under a configured folder, each with its folder's UB
     office (none: the global folder);
   - not a file excluded by id;
   - not a kind of document the source never indexes, by title (for the HR
     handbook: hiring-side material and documents about people).
3. Skips a file whose Drive modified time matches its row. For the others it
   extracts the text with the scan's own extractors, and only when the text
   changed, re-chunks it (`src/knowledge/chunk.ts`) and re-embeds it
   (gemini-embedding-001 @ 1536, as the insight pipeline).
4. Marks removed every indexed file that left the corpus, and deletes its
   passages.

A file that can't be read is recorded on its row (`error`) with no passages,
and is tried again next run. Each confirmed run is one `sync_runs` row,
source `knowledge:<source>`.

Cost: extraction uses no model for PDF, DOCX, PPTX or Google files, so a run
costs only the embeddings of changed passages.

## Configuration

`KNOWLEDGE_CORPORA`, a JSON array (ids only; this repository is public):

```json
[
  {
    "source": "hr_handbook",
    "driveId": "<shared drive id>",
    "folders": { "<folder id>": "<UB office name>", "<global folder id>": null },
    "excludeIds": ["<file id>"]
  }
]
```

An office name UB doesn't have is reported in the run (`unknownOffices`), and
that folder's files are indexed with no office.

## Before the first run

- The `drive` bot user must be a member of the shared drive.
- If the drive turns download off for readers, the bot needs it on (or a role
  that can download); otherwise binary files fail with the API's refusal,
  recorded per file.

## Running it

```sh
gcloud run jobs execute <drive-sync job> \
  --args=index-knowledge,--source,hr_handbook             # dry run: counts, no cost, no writes
gcloud run jobs execute <drive-sync job> \
  --args=index-knowledge,--source,hr_handbook,--confirm   # index
```

A daily schedule runs the confirmed form once the first run has been checked.
