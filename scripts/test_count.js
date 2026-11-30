const dns = require('node:dns');
dns.setDefaultResultOrder('ipv4first');
try {
  dns.setServers(['8.8.8.8', '8.8.4.4']);
} catch (e) {}

require('dotenv').config();
const mongoose = require('mongoose');

async function check() {
  await mongoose.connect(process.env.MONGODB_URI);
  const totalUsers = await mongoose.connection.collection('users').countDocuments({ isDeleted: { $ne: true } });
  const allUsers = await mongoose.connection.collection('users').countDocuments({});
  const activeRooms = await mongoose.connection.collection('rooms').countDocuments({ isLive: true });
  const totalRooms = await mongoose.connection.collection('rooms').countDocuments({});
  const totalCreators = await mongoose.connection.collection('users').countDocuments({ 
    $or: [{ isHost: true }, { isVerified: true }, { userRole: 'host' }] 
  });
  const countries = await mongoose.connection.collection('countries').countDocuments({ isActive: true });
  
  console.log({ totalUsers, allUsers, activeRooms, totalRooms, totalCreators, countries });
  process.exit(0);
}

check().catch(err => { console.error(err); process.exit(1); });
