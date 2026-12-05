CREATE TABLE workbench_marketplace_days (
  workspace_id text NOT NULL,
  store text NOT NULL,
  site text NOT NULL,
  day date NOT NULL,
  source text NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  digest text NOT NULL,
  updated_by text NOT NULL,
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id,store,site,day)
);
CREATE TABLE workbench_marketplace_products (
  workspace_id text NOT NULL,
  store text NOT NULL,
  site text NOT NULL,
  day date NOT NULL,
  spu text NOT NULL,
  name text NOT NULL,
  impressions bigint NOT NULL CHECK (impressions >= 0),
  clicks bigint NOT NULL CHECK (clicks >= 0),
  orders bigint NOT NULL CHECK (orders >= 0),
  units bigint NOT NULL CHECK (units >= 0),
  PRIMARY KEY (workspace_id,store,site,day,spu),
  FOREIGN KEY (workspace_id,store,site,day) REFERENCES workbench_marketplace_days ON DELETE CASCADE
);
