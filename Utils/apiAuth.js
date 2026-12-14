// iOS アプリ向け API の認証（ログイン中のセッション、または Bearer の JWT）
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const User = require('../models/users');
const Group = require('../models/groups');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret';

const requireApiLogin = async (req, res, next) => {
  if (req.user && req.user._id) return next();

  const authHeader = String(req.headers.authorization || '');
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'unauthorized', message: 'ログインが必要です' });
  }

  const token = authHeader.slice('Bearer '.length).trim();
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const userId = payload?.sub;
    if (!userId) {
      return res.status(401).json({ error: 'unauthorized', message: '認証に失敗しました' });
    }
    const user = await User.findById(userId).lean();
    if (!user) {
      return res.status(401).json({ error: 'unauthorized', message: '認証に失敗しました' });
    }
    req.user = user;
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'unauthorized', message: '認証に失敗しました' });
  }
};

// ログイン中のユーザーがグループのメンバーか。メンバーならグループを返す
const findMemberGroup = async (groupId, userId) => {
  if (!groupId || !mongoose.Types.ObjectId.isValid(String(groupId))) return null;
  const group = await Group.findById(groupId).select('members financeFiscalStartMonth').lean();
  if (!group) return null;
  const members = Array.isArray(group.members) ? group.members.map(String) : [];
  return members.includes(String(userId)) ? group : null;
};

module.exports = { JWT_SECRET, requireApiLogin, findMemberGroup };
