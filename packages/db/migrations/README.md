# Migrations

Names describe the change, not a random word pair. Drizzle generates names like `0007_striped_moon_knight` unless you pass one:

```
bun run db:generate --name=add_refund_table
```

Drizzle tracks applied migrations by the **hash of the SQL**, not the filename, so an existing migration can be renamed without it re-running. Renaming means editing both the `.sql` file and its `tag` in `meta/_journal.json`.

Never edit the SQL of a migration that has been applied anywhere. The hash changes and it runs again.
