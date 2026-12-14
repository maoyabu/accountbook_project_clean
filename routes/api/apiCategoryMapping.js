const express = require('express');
const router = express.Router();
const CategoryMapping = require('../../models/categoryMapping');
const { requireApiLogin, findMemberGroup } = require('../../Utils/apiAuth');

// このルーターは /api に直接つながるので、認証は各ルートに付ける（router.use だと /api 全体にかかる）
const requireGroupMember = async (req, res, next) => {
  try {
    const group = req.method === 'GET' ? req.query.group : req.body?.group;
    if (!group) return res.status(400).json({ error: 'group is required' });
    if (!(await findMemberGroup(group, req.user._id))) {
      return res.status(403).json({ error: 'forbidden_group', message: 'このグループの設定を扱う権限がありません' });
    }
    return next();
  } catch (err) {
    return next(err);
  }
};

router.get('/category-mapping', requireApiLogin, requireGroupMember, async (req, res, next) => {
  try {
    const doc = await CategoryMapping.findOne({ group: req.query.group });
    const mapping = doc?.mapping ? Object.fromEntries(doc.mapping) : {};
    return res.json({ mapping });
  } catch (err) {
    return next(err);
  }
});

router.put('/category-mapping', requireApiLogin, requireGroupMember, async (req, res, next) => {
  try {
    const { group, mapping } = req.body;
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
      return res.status(400).json({ error: 'group and mapping are required' });
    }

    await CategoryMapping.findOneAndUpdate(
      { group },
      { mapping, updatedAt: new Date() },
      { upsert: true, new: true }
    );
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
