import { logger as structuredLogger } from '../services/logger.js';
import mongoose from 'mongoose';

const connectDB = async () => {
  try {
    await mongoose.connect(process.env.MONGODB_URI);
    structuredLogger.info('database.connected');
  } catch {
    structuredLogger.error('database.connect_failed');
    process.exit(1);
  }
};

export default connectDB;