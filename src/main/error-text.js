"use strict";

/** 把任意抛出值转成可展示的错误文本：Error 取 message，其余值按字符串处理。 */
function errorText(error) {
  return String(error && error.message ? error.message : error);
}

module.exports = { errorText };
