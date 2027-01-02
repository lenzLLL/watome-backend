// Set before the app is imported: dotenv never overrides a variable that already exists.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgresql://watome:watome@localhost:54329/watome_test?schema=public';
process.env.FIREBASE_PROJECT_ID = 'watome-test';
process.env.S3_BUCKET = 'watome-test-bucket';
process.env.S3_REGION = 'eu-north-1';
process.env.AWS_ACCESS_KEY_ID = 'test';
process.env.AWS_SECRET_ACCESS_KEY = 'test';
