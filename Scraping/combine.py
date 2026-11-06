import pandas as pd
import numpy as np

# Load datasets
df_movie = pd.read_csv('movie_base_dataset.csv')
df_event = pd.read_csv('events_la_final.csv')

# Normalize Dataset
df1_unified = pd.DataFrame()
df1_unified['title'] = df_movie['Title']
df1_unified['description'] = df_movie['Film URL'].apply(lambda x: f"Film URL: {x}")
df1_unified['start_time'] = pd.NaT  # Will be populated or parsed as needed
df1_unified['location_name'] = df_movie['Ticket Links']
df1_unified['source_url'] = df_movie['Film URL']
df1_unified['category'] = 'Film'
df1_unified['image_url'] = np.nan

# Normalize Dataset
df2_unified = pd.DataFrame()
df2_unified['title'] = df_event['Title']
df2_unified['description'] = df_event['Description']
df2_unified['start_time'] = df_event['Date/Time']
df2_unified['location_name'] = df_event['Tags'].apply(lambda x: str(x).split(',')[0].strip() if pd.notnull(x) else np.nan)
df2_unified['source_url'] = df_event['URL']
df2_unified['category'] = df_event['Tags'].apply(lambda x: str(x).split(',')[1].strip() if pd.notnull(x) and ',' in str(x) else 'General')
df2_unified['image_url'] = df_event['Image URL']

# Concatenate into a Single Unified DataFrame
combined_df = pd.concat([df1_unified, df2_unified], ignore_index=True)

# Export to CSV ready for PostgreSQL ingestion
combined_df.to_csv('combined_events.csv', index=False)
print("Successfully generated combined_events.csv with shape:", combined_df.shape)