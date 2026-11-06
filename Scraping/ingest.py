import pandas as pd

df = pd.read_csv('combined_events.csv')

with open('insert_events.sql', 'w', encoding='utf-8') as f:
    f.write("BEGIN;\n")
    for _, row in df.iterrows():
        # Sanitize single quotes for raw SQL insertion
        title = str(row['title']).replace("'", "''") if pd.notnull(row['title']) else "Untitled Event"
        desc = str(row['description']).replace("'", "''") if pd.notnull(row['description']) else ""
        loc = str(row['location_name']).replace("'", "''") if pd.notnull(row['location_name']) else ""
        url = str(row['source_url']).replace("'", "''") if pd.notnull(row['source_url']) else ""
        cat = str(row['category']).replace("'", "''") if pd.notnull(row['category']) else "General"
        
        # Nullable fields formatted without nested-quote collisions
        st_val = str(row['start_time']).replace("'", "''") if pd.notnull(row['start_time']) else None
        st = f"'{st_val}'" if st_val else "NULL"

        img_val = str(row['image_url']).replace("'", "''") if pd.notnull(row['image_url']) else None
        img = f"'{img_val}'" if img_val else "NULL"

        # Idempotent upsert logic
        sql_statement = f"""INSERT INTO events (title, description, start_time, location_name, source_url, category, image_url)
VALUES ('{title}', '{desc}', {st}, '{loc}', '{url}', '{cat}', {img})
ON CONFLICT (LOWER(TRIM(title)), category) DO UPDATE SET
    description = EXCLUDED.description,
    start_time = EXCLUDED.start_time,
    location_name = EXCLUDED.location_name,
    source_url = EXCLUDED.source_url,
    image_url = EXCLUDED.image_url;\n"""
        
        f.write(sql_statement)
        
    f.write("COMMIT;\n")

print("Regenerated insert_events.sql with ON CONFLICT upsert handling successfully!")