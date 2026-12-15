import json
import os

import psycopg
from psycopg.rows import dict_row


# Aggregate inside Postgres so request content never crosses into the panel.
with psycopg.connect(
    os.environ["DATABASE_URL"], connect_timeout=5, row_factory=dict_row
) as connection:
    connection.read_only = True
    rows = connection.execute(
        """
        SELECT CASE
                   WHEN model_group LIKE 'chatgpt/%' AND model_group <> 'chatgpt/*'
                       THEN model_group
                   WHEN custom_llm_provider = 'chatgpt' AND model NOT LIKE 'chatgpt/%'
                       THEN 'chatgpt/' || model
                   ELSE COALESCE(NULLIF(model, ''), model_group)
               END AS model,
               COUNT(*) AS requests,
               SUM(prompt_tokens) AS input_tokens,
               SUM(completion_tokens) AS output_tokens,
               SUM(spend)::double precision AS total_spend
        FROM "LiteLLM_SpendLogs"
        WHERE "startTime" >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '30 days'
        GROUP BY 1
        """
    ).fetchall()
    print(json.dumps(rows))
