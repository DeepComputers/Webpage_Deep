-- Track only the repair status stages that actually took place
ALTER TABLE repair_ticket ADD COLUMN completed_stages TEXT DEFAULT '[]';
