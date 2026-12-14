const mongoose = require('mongoose');
const Schema = mongoose.Schema;

// サイト全体の設定（キーごとに1件）
const systemSettingSchema = new Schema({
  key: { type: String, required: true, unique: true },
  value: Schema.Types.Mixed,
  updatedBy: String
}, {
  timestamps: true
});

module.exports = mongoose.model('SystemSetting', systemSettingSchema);
