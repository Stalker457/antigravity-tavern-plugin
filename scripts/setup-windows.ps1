# Antigravity Tavern Plugin - Windows One-Click Installer
# Pure ASCII + UTF-8 decoded Chinese UI table:
# - Zero BOM: works cleanly with Windows PowerShell 5.1 "irm ... | iex"
# - Pure ASCII file bytes: zero mojibake with PS 5.1 "-File" on any Windows locale
# - Uses npm.cmd everywhere: bypasses default Restricted ExecutionPolicy

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # Newer PowerShell versions enable TLS 1.2+ by default.
}

$script:AgyZhB64 = (
  'eyJ3YXJuX3ByZWZpeCI6Ilvmj5DnpLpdIiwibm9kZV9vayI6IuW3suajgOa1i+WIsCBOb2RlLmpz' +
  'IHZ7MH3vvIjmu6HotrMgPj0gMjAg6KaB5rGC77yJIiwibm9kZV9pbnN0YWxsaW5nIjoi5pyq5qOA' +
  '5rWL5YiwIE5vZGUuanMgPj0gMjDvvIzmraPlnKjkuIvovb3lronoo4XlrpjmlrnmnIDmlrAgTFRT' +
  '77yIeDY077yJLi4uIiwibm9kZV9wYXJzZV9lcnIiOiLml6Dms5Xku44gbm9kZWpzLm9yZyDop6Pm' +
  'npDmnIDmlrAgTFRTIOeJiOacrO+8jOivt+ajgOafpee9kee7nOaIluS7o+eQhuiuvue9ruOAgiIs' +
  'Im5vZGVfZG93bmxvYWRpbmciOiLmraPlnKjkuIvovb0gTm9kZS5qcyB7MH0gLi4uIiwibm9kZV9t' +
  'c2lfcnVubmluZyI6Iuato+WcqOmdmem7mOWuieijhSBOb2RlLmpzIHswfSAuLi4iLCJub2RlX21z' +
  'aV9lcnIiOiJOb2RlLmpzIOWuieijheWksei0pe+8iG1zaWV4ZWMgZXhpdD17MH3vvInjgIIiLCJu' +
  'b2RlX2FmdGVyX2VyciI6Ik5vZGUuanMg5a6J6KOF5a6M5oiQ5L2G5b2T5YmN6L+b56iL5pyq6K+G' +
  '5Yir5YiwID49IDIw77yI5a6e5rWLIHZ7MH3vvInvvIzor7fph43lvIAgUG93ZXJTaGVsbCDlkI7p' +
  'h43or5XjgIIiLCJub2RlX2RvbmUiOiJOb2RlLmpzIHswfSDlronoo4XmiJDlip8iLCJnaXRfb2si' +
  'OiLlt7Lmo4DmtYvliLAgezB9IiwiZ2l0X2ZldGNoaW5nIjoi5pyq5qOA5rWL5YiwIEdpdO+8jOat' +
  'o+WcqOiOt+WPliBHaXQgZm9yIFdpbmRvd3Mg5pyA5pawIDY0IOS9jeWuieijheWMhS4uLiIsImdp' +
  'dF9wYXJzZV9lcnIiOiLml6Dms5Xop6PmnpAgR2l0IGZvciBXaW5kb3dzIOS4i+i9veWcsOWdgO+8' +
  'jOivt+ajgOafpee9kee7nOaIluaJi+WKqOWuieijhSBHaXTvvJpodHRwczovL2dpdC1zY20uY29t' +
  'L2Rvd25sb2FkL3dpbiIsImdpdF9kb3dubG9hZGluZyI6Iuato+WcqOS4i+i9vSB7MH0gLi4uIiwi' +
  'Z2l0X2luc3RhbGxpbmciOiLmraPlnKjpnZnpu5jlronoo4UgR2l0IGZvciBXaW5kb3dzIC4uLiIs' +
  'ImdpdF9lcnIiOiJHaXQg5a6J6KOF5aSx6LSl77yIZXhpdD17MH3vvInjgIIiLCJnaXRfYWZ0ZXJf' +
  'ZXJyIjoiR2l0IOWuieijheWujOaIkOS9huacquWcqCBQQVRIIOS4reajgOa1i+WIsCBnaXQuZXhl' +
  '77yM6K+36YeN5byAIFBvd2VyU2hlbGwg5ZCO6YeN6K+V44CCIiwiZ2l0X2RvbmUiOiJHaXQgZm9y' +
  'IFdpbmRvd3Mg5a6J6KOF5oiQ5YqfIiwiYWd5X29rIjoi5bey5qOA5rWL5YiwIEFudGlncmF2aXR5' +
  'IENMSe+8mnswfSIsImFneV9pbnN0YWxsaW5nIjoi5pyq5qOA5rWL5Yiw54us56uLIEFudGlncmF2' +
  'aXR5IENMSe+8jOato+WcqOWuieijheWumOaWuSBDTEkuLi4iLCJhZ3lfYWZ0ZXJfZXJyIjoiQW50' +
  'aWdyYXZpdHkgQ0xJIOWuieijheWQjuS7jeacquaJvuWIsCBhZ3kuZXhl77yM6K+36YeN5byAIFBv' +
  'd2VyU2hlbGwg5ZCO6aqM6K+BIGFneSAtLXZlcnNpb27jgIIiLCJhZ3lfZG9uZSI6IkFudGlncmF2' +
  'aXR5IENMSSDlronoo4XmiJDlip/vvJp7MH0iLCJiYXRfc3RhcnRpbmciOiJbQW50aWdyYXZpdHkg' +
  'VGF2ZXJuXSDmraPlnKjlkK/liqjml6DlpLQgQUNQIOmFkummhuacjeWKoe+8jOivt+S/neaMgeac' +
  'rOeql+WPo+W8gOWQry4uLiIsImJhdF9zdGFuZGFsb25lX3N0YXJ0aW5nIjoiW1NpbGx5VGF2ZXJu' +
  'XSDmraPlnKjlkK/liqjnuq/lrpjmlrnphZLppobvvIjkuI3lkKsgQW50aWdyYXZpdHkg5o+S5Lu2' +
  '77yJ77yM6K+35L+d5oyB5pys56qX5Y+j5byA5ZCvLi4uIiwiYmF0X2ZhaWxlZCI6IltBbnRpZ3Jh' +
  'dml0eSBUYXZlcm5dIOacjeWKoeW8guW4uOmAgOWHuu+8jOivt+afpeeci+S4iuaWueaKpemUmeS/' +
  'oeaBr+OAgiIsInBvcnRfZXJyIjoi56uv5Y+j5Y+C5pWw6Z2e5rOV77yaezB977yI5pyJ5pWI6IyD' +
  '5Zu0IDEuLjY1NTM177yJ44CCIiwicG9ydF9wcm9tcHQiOiLor7fovpPlhaXphZLppobnq6/lj6Pl' +
  'j7cgWzEwMjQtNjU1MzXvvIznm7TmjqXlm57ovabpmo/mnLrliIbphY3pq5jkvY3nq6/lj6NdIiwi' +
  'cG9ydF9jb25mbGljdCI6Iuerr+WPoyB7MH0g5bey6KKr5Y2g55So77yM6K+35pu05o2i5YW25LuW' +
  '56uv5Y+j5Y+344CCIiwicHJveHlfc2V0Ijoi5bey6YWN572u6L+b56iL5Luj55CG77yaezB9Iiwi' +
  'bWVudV90aXRsZSI6Ij09PT09PT09PT09PT09PT0gQW50aWdyYXZpdHkgVGF2ZXJuIFBsdWdpbiBX' +
  'aW5kb3dzIOS4gOmUruWuieijhSA9PT09PT09PT09PT09PT09IiwibWVudV9vcHQxIjoiICAxKSBB' +
  'bnRpZ3Jhdml0eSBDTEkrU2lsbHlUYXZlcm7ni6znq4vlronoo4XvvIjmjqjojZDvvIkiLCJtZW51' +
  'X29wdDIiOiIgIDIpIOaOpeWFpeeOsOaciVNpbGx5VGF2ZXJuIiwibWVudV9vcHQzIjoiICAzKSBB' +
  'bnRpZ3Jhdml0eSDmoYzpnaLnq6/pg6jnvbIiLCJtZW51X29wdDQiOiIgIDQpIOWNuOi9veacrOaP' +
  'kuS7tiIsIm1lbnVfcHJvbXB0Ijoi6K+36YCJ5oup5pON5L2cIFsxLzIvMy8077yM6buY6K6kIDFd' +
  'IiwibWVudV9pbnZhbGlkIjoi6Z2e5rOV6YCJ5oup77yaezB977yI6K+36L6T5YWlIDHjgIEy44CB' +
  'MyDmiJYgNO+8ieOAgiIsIm1vZGVfZXJyIjoi5LiN5pSv5oyB55qE5qih5byP77yaezB977yI5LuF' +
  '5pSv5oyBIGRlc2t0b3AgLyBjbGkgLyBleHRlcm5hbCAvIHVuaW5zdGFsbO+8ieOAgiIsIm1vZGVf' +
  'c3VtbWFyeSI6IuaJp+ihjOaooeW8j++8mnswfSB8IOaPkuS7tuebruW9le+8mnsxfSIsImRlc2t0' +
  'b3BfbWlzc2luZ18xIjoi5pyq5qOA5rWL5Yiw5pys5Zyw5bey5a6J6KOFIEFudGlncmF2aXR5IOah' +
  'jOmdouerr++8iGh0dHBzOi8vYW50aWdyYXZpdHkuZ29vZ2xlL2Rvd25sb2Fk77yJ44CCIiwiZGVz' +
  'a3RvcF9taXNzaW5nXzIiOiLohJrmnKzlsIbnu6fnu63lrozmiJDmj5Lku7bpg6jnvbLvvIzlkI7n' +
  'u63lronoo4XlubbmiZPlvIAgQW50aWdyYXZpdHkg5qGM6Z2i56uv5Y2z5Y+v55u05o6l5L2/55So' +
  '44CCIiwicmVwb191cGRhdGluZyI6IuajgOa1i+WIsOW3suacieS7k+W6k+ebruW9le+8jOato+Wc' +
  'qOWwneivleabtOaWsO+8mnswfSIsInJlcG9fcHVsbF93YXJuIjoiZ2l0IHB1bGwg5pyq6IO95b+r' +
  '6L+b5pu05paw77yM5bCG5Z+65LqO5b2T5YmN5pys5Zyw5Luj56CB57un57ut5p6E5bu66YOo572y' +
  '44CCIiwicmVwb19jbG9uaW5nIjoi5q2j5Zyo5YWL6ZqG5LuT5bqT77yaezB9IiwicmVwb19jbG9u' +
  'ZV9lcnIiOiJnaXQgY2xvbmUg5aSx6LSl77yIZXhpdD17MH3vvInjgIIiLCJucG1faW5zdGFsbGlu' +
  'ZyI6Iuato+WcqOWuieijheS+nei1li4uLiIsIm5wbV9pbnN0YWxsX2VyciI6Im5wbS5jbWQgaW5z' +
  'dGFsbCDlpLHotKXvvIhleGl0PXswfe+8ieOAgiIsImRlcGxveV9ydW5uaW5nIjoi5q2j5Zyo5omn' +
  '6KGM5qGM6Z2i56uv5LiA6ZSu5p6E5bu644CB6YOo572y5o+S5Lu25LiO6aKE6KOF54us56uLIFNp' +
  'bGx5VGF2ZXJuLi4uIiwiZGVwbG95X2VyciI6Im5wbS5jbWQgcnVuIGRlcGxveSDlpLHotKXvvIhl' +
  'eGl0PXswfe+8ieOAgiIsImJ1aWxkX3J1bm5pbmciOiLmraPlnKjnvJbor5Hmj5Lku7blubbpooTo' +
  'o4Xni6znq4sgU2lsbHlUYXZlcm4uLi4iLCJidWlsZF9vbmx5X3J1bm5pbmciOiLmraPlnKjnvJbo' +
  'r5Hmj5Lku7bkuqfniakuLi4iLCJidWlsZF9lcnIiOiJucG0uY21kIHJ1biBidWlsZCDlpLHotKXv' +
  'vIhleGl0PXswfe+8ieOAgiIsInN0X2luc3RhbGxfZXJyIjoi6aKE6KOFIFNpbGx5VGF2ZXJuIOWk' +
  'sei0pe+8iGV4aXQ9ezB977yJ44CCIiwiYmF0X25hbWVfZGVza3RvcCI6IuWQr+WKqOmFkummhi3m' +
  'tY/op4jlmajmqKHlvI8uYmF0IiwiYmF0X25hbWVfY2xpIjoi5ZCv5Yqo6YWS6aaGLmJhdCIsImJh' +
  'dF9yZXBvX29rIjoi5bey55Sf5oiQ5b+r5o235ZCv5Yqo6ISa5pys77yaezB9IiwiYmF0X2Rlc2t0' +
  'b3Bfb2siOiLlt7LlnKjmoYzpnaLnlJ/miJDlv6vmjbfmlrnlvI/vvJp7MH0iLCJleHRfc2Nhbm5p' +
  'bmciOiLmraPlnKjmiavmj4/mnKzmnLrlt7LmnInnmoQgU2lsbHlUYXZlcm4g55uu5b2VLi4uIiwi' +
  'ZXh0X2ZvdW5kX3RpdGxlIjoi5qOA5rWL5Yiw5Lul5LiL5bey5pyJIFNpbGx5VGF2ZXJuIOebruW9' +
  'le+8miIsImV4dF9mb3VuZF9tYW51YWwiOiIgIDApIOaJi+WKqOi+k+WFpeWFtuS7lumFkummhuag' +
  'ueebruW9lSIsImV4dF9jaG9vc2VfcHJvbXB0Ijoi6K+36YCJ5oup6KaB5o6l5YWl55qE6YWS6aaG' +
  '57yW5Y+3IFvpu5jorqQgMV0iLCJleHRfY2hvb3NlX2ludmFsaWQiOiLpnZ7ms5XnvJblj7fvvJp7' +
  'MH3jgIIiLCJleHRfaW5wdXRfcHJvbXB0Ijoi6K+36L6T5YWl77yI5oiW55u05o6l5ouW5YWl77yJ' +
  '546w5pyJIFNpbGx5VGF2ZXJuIOagueebruW9lei3r+W+hCIsImV4dF9ub3RfZm91bmRfYXV0byI6' +
  'IuacquiHquWKqOaOoua1i+WIsOeOsOaciSBTaWxseVRhdmVybiDnm67lvZXvvIzor7fmiYvliqjo' +
  'vpPlhaXot6/lvoTjgIIiLCJleHRfbm9uX2ludGVyYWN0aXZlX25lZWQiOiLpnZ7kuqTkupIgZXh0' +
  'ZXJuYWwg5qih5byP6ZyA5oyH5a6aIC1TdFJvb3QgPOeOsOaciemFkummhuagueebruW9lT7vvIjm' +
  'nKroh6rliqjlrprkvY3liLDllK/kuIDphZLppobvvInjgIIiLCJleHRfYXV0b19waWNrZWQiOiLl' +
  't7Loh6rliqjlrprkvY3liLDllK/kuIDnjrDmnInphZLppobvvJp7MH0iLCJleHRfZGlyX21pc3Np' +
  'bmciOiLmjIflrprnmoTphZLppobnm67lvZXkuI3lrZjlnKjvvJp7MH0iLCJleHRfZGlyX3dhcm4i' +
  'OiLor6Xnm67lvZXmnKrmo4DmtYvliLDlhbjlnosgU2lsbHlUYXZlcm4g5qCH6K+G77yIcGFja2Fn' +
  'ZS5qc29uIC8gc2VydmVyLmpz77yJ77yM5bCG57un57ut5bCd6K+V5oyJ5qCH5YeG55uu5b2V57uT' +
  '5p6E5rOo5YWl5o+S5Lu277yaezB9IiwiZXh0X2V4cG9ydGluZyI6Iuato+WcqOWQkeeOsOaciemF' +
  'kummhuazqOWFpeaPkuS7tu+8mnswfSIsImV4dF9leHBvcnRfZXJyIjoi5a+85Ye65o+S5Lu25Yiw' +
  '546w5pyJ6YWS6aaG5aSx6LSl77yIZXhpdD17MH3vvInjgIIiLCJleHRfY2ZnX29rIjoi5bey5qOA' +
  '5rWL5Yiw546w5pyJ6YWS6aaGIGNvbmZpZy55YW1sIOW3suW8gOWQryBlbmFibGVTZXJ2ZXJQbHVn' +
  'aW5zOiB0cnVl44CCIiwiZXh0X2NmZ19taXNzaW5nIjoi5pyq5Zyo546w5pyJ6YWS6aaG55uu5b2V' +
  '5om+5YiwIGNvbmZpZy55YW1s77yM6K+35byA5ZCvIGVuYWJsZVNlcnZlclBsdWdpbnM6IHRydWUg' +
  '5ZCO6YeN5ZCv6YWS6aaG44CCIiwiZXh0X2NmZ19uZWVkX3Byb21wdCI6IuajgOa1i+WIsOeOsOac' +
  'iemFkummhiBjb25maWcueWFtbCDmnKrlvIDlkK8gZW5hYmxlU2VydmVyUGx1Z2luczogdHJ1Ze+8' +
  'jOaYr+WQpuiHquWKqOWkh+S7veS4uiBjb25maWcueWFtbC5hZ3ktYmFrIOW5tuW8gOWQr++8n1tZ' +
  'L25dIiwiZXh0X2NmZ191cGRhdGVkIjoi5bey5aSH5Lu95Y6f6YWN572u6IezIHswfe+8jOW5tuW8' +
  'gOWQryBlbmFibGVTZXJ2ZXJQbHVnaW5zOiB0cnVl44CCIiwiZXh0X2NmZ19za2lwcGVkIjoi5bey' +
  '5L+d5oyBIGNvbmZpZy55YW1sIOWOn+agt+S4jeWPmO+8jOivt+aJi+WKqOW8gOWQryBlbmFibGVT' +
  'ZXJ2ZXJQbHVnaW5zOiB0cnVlIOWQjumHjeWQr+mFkummhuOAgiIsImV4dF9jZmdfbm9uaW50ZXJh' +
  'Y3RpdmUiOiLmo4DmtYvliLAgY29uZmlnLnlhbWwg5pyq5byA5ZCvIGVuYWJsZVNlcnZlclBsdWdp' +
  'bnM6IHRydWXvvIzor7fmiYvliqjmlLnkuLogdHJ1ZSDlkI7ph43lkK/phZLppobjgIIiLCJwYXRo' +
  'c190aXRsZSI6IuWuieijheS9jee9ruaxh+aAu++8miIsInBhdGhfcmVwbyI6IiAg5o+S5Lu255uu' +
  '5b2V77yaICAgICAgezB9IiwicGF0aF9zdF9hcHAiOiIgIOeLrOeri+mFkummhueoi+W6j++8miAg' +
  'ezB9IiwicGF0aF9zdF9kYXRhIjoiICDni6znq4vphZLppobmlbDmja7vvJogIHswfSIsImRvbmVf' +
  'YmFubmVyIjoiPT09PT09PT09PT09PT09PSDlronoo4XkuI7pg6jnvbLlrozmiJAgPT09PT09PT09' +
  'PT09PT09PSIsImRvbmVfdXJsIjoi6YWS6aaG6K6/6Zeu5Zyw5Z2A77yaaHR0cDovLzEyNy4wLjAu' +
  'MTp7MH0vIiwiZG9uZV9leHRfdXJsIjoi6YWS6aaG6K6/6Zeu5Zyw5Z2A77yaaHR0cDovLzEyNy4w' +
  'LjAuMTp7MH0v77yI6YeN5ZCv546w5pyJIFNpbGx5VGF2ZXJuIOWQjuaJk+W8gO+8iSIsImRvbmVf' +
  'ZGVza3RvcF8xIjoiMS4g5omT5byAIEFudGlncmF2aXR5IOahjOmdouerr+W5tuWQr+eUqOaPkuS7' +
  'tu+8jOWcqOS+p+i+uSBBdXggUGFuZSDmiZPlvIAgU2lsbHlUYXZlcm7vvJsiLCJkb25lX2Rlc2t0' +
  'b3BfMiI6IiAgIOaIluiAheebtOaOpeWPjOWHu+ahjOmdoueahOOAjOWQr+WKqOmFkummhi3mtY/o' +
  'p4jlmajmqKHlvI8uYmF044CN5Zyo5rWP6KeI5Zmo5Lit5L2/55So44CCIiwiZG9uZV9jbGlfMSI6' +
  'IjEuIOebtOaOpeWPjOWHu+ahjOmdoueahOOAjOWQr+WKqOmFkummhi5iYXTjgI3vvIznlKjmtY/o' +
  'p4jlmajmiZPlvIDkuIrmlrnphZLppoblnLDlnYDjgIIiLCJkb25lX2V4dF8xIjoiMS4g5bey5bCG' +
  '5o+S5Lu25rOo5YWl5Yiw5L2g55qE546w5pyJ6YWS6aaG77yaezB9IiwiZG9uZV9leHRfMiI6IiAg' +
  'IC0g5pyN5Yqh56uv5o+S5Lu277yaezB9IiwiZG9uZV9leHRfMyI6IiAgIC0g5YmN56uv5omp5bGV' +
  '77yaICB7MH0iLCJkb25lX2V4dF80IjoiMi4g6K+36YeN5ZCv5L2g55qE546w5pyJIFNpbGx5VGF2' +
  'ZXJu77yM5omT5byA6aG16Z2i5ZCO6L+b5YWl5o+S5Lu25o6n5Yi25Lit5b+D54K55Ye744CM572R' +
  '6aG155m75b2V44CN5a6M5oiQ5Liq5Lq6IEdvb2dsZSDotKblj7fmjojmnYPljbPlj6/lvIDogYrv' +
  'vIEiLCJkb25lX2NvbW1vbl8yIjoiMi4g5o+S5Lu25bey6Ieq5Yqo5byA5ZCv6buY6K6kIEFDUCDm' +
  'qKHlvI/lubboh6rliqjov57mjqUgQVBJIOerr+eCueOAgiIsImRvbmVfY29tbW9uXzMiOiIzLiDp' +
  'ppbmrKHkvb/nlKjlj6rpnIDlnKjphZLppobmj5Lku7bmjqfliLbkuK3lv4Pngrnlh7vjgIznvZHp' +
  'obXnmbvlvZXjgI3vvIzlrozmiJDkuKrkurogR29vZ2xlIOi0puWPt+aOiOadg+WNs+WPr+W8gOiB' +
  'iu+8gSIsInVuaW5zdF9zdGFydCI6Ij09PT09PT09PT09PT09PT0g5Y246L29IEFudGlncmF2aXR5' +
  'IFRhdmVybiBQbHVnaW4gPT09PT09PT09PT09PT09PSIsInVuaW5zdF9yZW1vdmVkIjoi5bey56e7' +
  '6Zmk77yaezB9IiwidW5pbnN0X3NraXBfcmVwbyI6Iui3s+i/h+WIoOmZpOebruW9le+8iOacquiv' +
  'huWIq+S4uuacrOaPkuS7tuS7k+W6k+ebruW9le+8ie+8mnswfSIsInVuaW5zdF9yZXBvX2xvY2tl' +
  'ZCI6IuebruW9leiiq+W9k+WJjee7iOerr+aIluWFtuS7lui/m+eoi+WNoOeUqO+8jOacquiDveWu' +
  'jOWFqOWIoOmZpO+8jOivt+WFs+mXreWNoOeUqOWQjuaJi+WKqOWIoOmZpO+8mnswfSIsInVuaW5z' +
  'dF9ub3RoaW5nIjoi5pyq5qOA5rWL5Yiw5Y+v56e76Zmk55qE5o+S5Lu25q6L55WZ5paH5Lu244CC' +
  'IiwidW5pbnN0X2RvbmUiOiLljbjovb3lrozmiJDvvIEiLCJ1bmluc3RfZG9uZV93aXRoX3N0Ijoi' +
  '5Y246L295a6M5oiQ77yB5bey6L+e5ZCM54us56uL5a6J6KOF55qEIFNpbGx5VGF2ZXJuIOS4gOW5' +
  'tuenu+mZpOOAgiIsInVuaW5zdF9tYW5hZ2VkX2ZvdW5kIjoi5qOA5rWL5Yiw6YCa6L+H5pa55byP' +
  'IDEg54us56uL5a6J6KOF55qEIFNpbGx5VGF2ZXJu77yI5ZCr6KeS6Imy5Y2h5LiO6IGK5aSp6K6w' +
  '5b2V77yJ77yaezB9IiwidW5pbnN0X2tlZXBfcHJvbXB0Ijoi5piv5ZCm5L+d55WZ6K+l54us56uL' +
  '6YWS6aaG77yfW1kvbu+8jOm7mOiupOS/neeVmV0iLCJ1bmluc3Rfa2VwdF9iYXQiOiLlt7Lkv53n' +
  'lZnnuq/lrpjmlrnphZLppoblubbmm7TmlrDlkK/liqjlv6vmjbfmlrnlvI/vvIjkuI3lkKvmnKzm' +
  'j5Lku7bvvIzlnLDlnYAgaHR0cDovLzEyNy4wLjAuMToxODc2NS/vvInvvJp7MH0iLCJ1bmluc3Rf' +
  'ZGF0YV9ub3RlIjoi5o+Q56S677ya54us56uL6YWS6aaG5pWw5o2u55uu5b2V5bey5Y6f5qC35L+d' +
  '55WZ77yaezB9IiwiaGVscF90ZXh0Ijoi55So5rOV77yacG93ZXJzaGVsbCAtRXhlY3V0aW9uUG9s' +
  'aWN5IEJ5cGFzcyAtRmlsZSBzY3JpcHRzXFxzZXR1cC13aW5kb3dzLnBzMSBbLU1vZGUgZGVza3Rv' +
  'cHxjbGl8ZXh0ZXJuYWx8dW5pbnN0YWxsXSBbLVN0Um9vdCA8546w5pyJ6YWS6aaG55uu5b2VPl0g' +
  'Wy1Qb3J0IDE4NzY1XSBbLVByb3h5IGh0dHA6Ly8uLi5dIFstSW5zdGFsbERpciA855uu5b2VPl0g' +
  'Wy1SZXBvVXJsIDzlnLDlnYA+XSBbLVVuaW5zdGFsbF0gWy1Ob25JbnRlcmFjdGl2ZV0ifQ=='
)
$script:M = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($script:AgyZhB64)) | ConvertFrom-Json

function Format-Msg {
  param(
    [string]$Template,
    [object[]]$Values = @()
  )
  if ($Values.Count -eq 0) { return $Template }
  return [string]::Format($Template, $Values)
}

function Write-SafeHost {
  param(
    [string]$Text = '',
    [string]$Color = ''
  )
  try {
    if ($Color -and -not [Console]::IsOutputRedirected) {
      Write-Host $Text -ForegroundColor $Color
    } else {
      Write-Host $Text
    }
  } catch {
    [Console]::Out.WriteLine($Text)
  }
}

function Write-Step {
  param([string]$Message)
  Write-SafeHost -Text "[agy-setup] $Message" -Color 'Cyan'
}

function Write-Ok {
  param([string]$Message)
  Write-SafeHost -Text "[agy-setup] [OK] $Message" -Color 'Green'
}

function Write-WarnLine {
  param([string]$Message)
  Write-SafeHost -Text "[agy-setup] $($script:M.warn_prefix) $Message" -Color 'Yellow'
}

function Get-ManagedPluginDataDir {
  return (Join-Path $env:USERPROFILE '.gemini\antigravity\plugin_data\antigravity-tavern-plugin')
}

function Get-CliPluginDataDir {
  return (Join-Path $env:USERPROFILE '.gemini\antigravity-cli\plugin_data\antigravity-tavern-plugin')
}

function Get-GlobalPluginDir {
  return (Join-Path $env:USERPROFILE '.gemini\config\plugins\antigravity-tavern-plugin')
}

function Get-ExternalRegistryFile {
  return (Join-Path (Get-ManagedPluginDataDir) 'external-st-roots.txt')
}

function Refresh-SessionPath {
  $parts = New-Object System.Collections.Generic.List[string]
  foreach ($scope in @('Machine', 'User')) {
    $raw = [Environment]::GetEnvironmentVariable('Path', $scope)
    if (-not [string]::IsNullOrWhiteSpace($raw)) {
      foreach ($item in ($raw -split ';')) {
        $trimmed = $item.Trim()
        if ($trimmed -and -not $parts.Contains($trimmed)) {
          $parts.Add($trimmed)
        }
      }
    }
  }

  $extraDirs = @(
    (Join-Path $env:ProgramFiles 'nodejs'),
    (Join-Path $env:ProgramFiles 'Git\cmd'),
    (Join-Path $env:LOCALAPPDATA 'agy\bin')
  )
  foreach ($dir in $extraDirs) {
    if ($dir -and (Test-Path -LiteralPath $dir) -and -not $parts.Contains($dir)) {
      $parts.Add($dir)
    }
  }

  $env:PATH = ($parts -join ';')
}

function Get-NodeMajorVersion {
  $cmd = Get-Command 'node.exe' -ErrorAction SilentlyContinue
  if (-not $cmd) { $cmd = Get-Command 'node' -ErrorAction SilentlyContinue }
  if (-not $cmd) { return 0 }
  try {
    $ver = (& $cmd.Source -v 2>$null).Trim()
    if ($ver -match '^v?(\d+)\.') {
      return [int]$Matches[1]
    }
  } catch {
    return 0
  }
  return 0
}

function Ensure-NodeJs {
  Refresh-SessionPath
  $major = Get-NodeMajorVersion
  if ($major -ge 20) {
    Write-Ok (Format-Msg $script:M.node_ok @($major))
    return
  }

  Write-Step $script:M.node_installing
  $indexJson = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json'
  $ltsEntry = $indexJson | Where-Object { $_.lts } | Select-Object -First 1
  if (-not $ltsEntry -or -not $ltsEntry.version) {
    throw $script:M.node_parse_err
  }
  $ltsVer = [string]$ltsEntry.version
  $msiPath = Join-Path $env:TEMP "node-$ltsVer-x64.msi"
  $msiUrl = "https://nodejs.org/dist/$ltsVer/node-$ltsVer-x64.msi"
  Write-Step (Format-Msg $script:M.node_downloading @($ltsVer))
  Invoke-WebRequest -Uri $msiUrl -OutFile $msiPath -UseBasicParsing
  Write-Step (Format-Msg $script:M.node_msi_running @($ltsVer))
  $proc = Start-Process -FilePath 'msiexec.exe' -ArgumentList "/i `"$msiPath`" /qn /norestart" -Wait -PassThru
  if ($proc.ExitCode -ne 0 -and $proc.ExitCode -ne 3010) {
    throw (Format-Msg $script:M.node_msi_err @($proc.ExitCode))
  }
  Remove-Item -LiteralPath $msiPath -Force -ErrorAction SilentlyContinue
  Refresh-SessionPath

  $afterMajor = Get-NodeMajorVersion
  if ($afterMajor -lt 20) {
    throw (Format-Msg $script:M.node_after_err @($afterMajor))
  }
  Write-Ok (Format-Msg $script:M.node_done @($ltsVer))
}

function Ensure-Git {
  Refresh-SessionPath
  if (Get-Command 'git.exe' -ErrorAction SilentlyContinue) {
    $gitVer = (& git.exe --version 2>$null).Trim()
    Write-Ok (Format-Msg $script:M.git_ok @($gitVer))
    return
  }

  Write-Step $script:M.git_fetching
  $release = Invoke-RestMethod -Uri 'https://api.github.com/repos/git-for-windows/git/releases/latest'
  $assets = @($release.assets)
  $asset = $assets | Where-Object { $_.name -match '^Git-.*-64-bit\.exe$' } | Select-Object -First 1
  if (-not $asset -or -not $asset.browser_download_url) {
    throw $script:M.git_parse_err
  }
  $setupPath = Join-Path $env:TEMP 'git-for-windows-setup.exe'
  Write-Step (Format-Msg $script:M.git_downloading @($asset.name))
  Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $setupPath -UseBasicParsing
  Write-Step $script:M.git_installing
  $proc = Start-Process -FilePath $setupPath -ArgumentList '/VERYSILENT /NORESTART' -Wait -PassThru
  if ($proc.ExitCode -ne 0) {
    throw (Format-Msg $script:M.git_err @($proc.ExitCode))
  }
  Remove-Item -LiteralPath $setupPath -Force -ErrorAction SilentlyContinue
  Refresh-SessionPath

  if (-not (Get-Command 'git.exe' -ErrorAction SilentlyContinue)) {
    throw $script:M.git_after_err
  }
  Write-Ok $script:M.git_done
}

function Find-AgyExecutable {
  Refresh-SessionPath
  $localExe = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
  if (Test-Path -LiteralPath $localExe) { return $localExe }
  $cmdExe = Get-Command 'agy.exe' -ErrorAction SilentlyContinue
  if ($cmdExe) { return $cmdExe.Source }
  $cmdAny = Get-Command 'agy' -ErrorAction SilentlyContinue
  if ($cmdAny) { return $cmdAny.Source }
  return $null
}

function Ensure-AgyCli {
  $agyBin = Find-AgyExecutable
  if ($agyBin) {
    $ver = (& $agyBin --version 2>$null | Select-Object -First 1)
    Write-Ok (Format-Msg $script:M.agy_ok @($ver))
    return $agyBin
  }

  Write-Step $script:M.agy_installing
  $installScript = Invoke-RestMethod -Uri 'https://antigravity.google/cli/install.ps1'
  Invoke-Expression $installScript
  Refresh-SessionPath

  $agyBin = Find-AgyExecutable
  if (-not $agyBin) {
    throw $script:M.agy_after_err
  }
  $ver = (& $agyBin --version 2>$null | Select-Object -First 1)
  Write-Ok (Format-Msg $script:M.agy_done @($ver))
  return $agyBin
}

function Test-AntigravityDesktopInstalled {
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Antigravity'),
    (Join-Path $env:LOCALAPPDATA 'Antigravity'),
    (Join-Path $env:ProgramFiles 'Antigravity')
  )
  foreach ($dir in $candidates) {
    if ($dir -and (Test-Path -LiteralPath $dir)) { return $true }
  }
  return $false
}

function Test-SillyTavernRoot {
  param([string]$Dir)
  if ([string]::IsNullOrWhiteSpace($Dir)) { return $false }
  if (-not (Test-Path -LiteralPath $Dir -PathType Container)) { return $false }
  $pkgPath = Join-Path $Dir 'package.json'
  if (Test-Path -LiteralPath $pkgPath -PathType Leaf) {
    try {
      $raw = [System.IO.File]::ReadAllText($pkgPath, [System.Text.Encoding]::UTF8)
      if ($raw -match '(?i)"name"\s*:\s*"sillytavern"') { return $true }
    } catch {
      # Ignore unreadable package.json
    }
  }
  $serverJs = Join-Path $Dir 'server.js'
  $publicDir = Join-Path $Dir 'public'
  $dataDir = Join-Path $Dir 'data'
  $defaultDir = Join-Path $Dir 'default'
  if ((Test-Path -LiteralPath $serverJs -PathType Leaf) -and (Test-Path -LiteralPath $publicDir -PathType Container)) {
    if ((Test-Path -LiteralPath $dataDir -PathType Container) -or (Test-Path -LiteralPath $defaultDir -PathType Container)) {
      return $true
    }
  }
  return $false
}

function Find-ExistingSillyTavernDirs {
  $managedSt = (Join-Path (Get-ManagedPluginDataDir) 'sillytavern').ToLowerInvariant()
  $seen = New-Object System.Collections.Generic.HashSet[string]
  $found = New-Object System.Collections.Generic.List[string]

  $tryAdd = {
    param([string]$Candidate)
    if ([string]::IsNullOrWhiteSpace($Candidate)) { return }
    if (-not (Test-Path -LiteralPath $Candidate -PathType Container)) { return }
    try {
      $full = [System.IO.Path]::GetFullPath($Candidate).TrimEnd('\')
    } catch {
      return
    }
    $key = $full.ToLowerInvariant()
    if ($key -eq $managedSt) { return }
    if ($seen.Contains($key)) { return }
    if (Test-SillyTavernRoot -Dir $full) {
      [void]$seen.Add($key)
      $found.Add($full)
    }
  }

  $desktopDir = [Environment]::GetFolderPath('Desktop')
  $docsDir = [Environment]::GetFolderPath('MyDocuments')
  $cwdPath = (Get-Location).Path

  $directCandidates = @(
    $cwdPath,
    (Join-Path $cwdPath 'SillyTavern'),
    (Join-Path $env:USERPROFILE 'SillyTavern'),
    (Join-Path $env:USERPROFILE 'sillytavern')
  )
  if ($desktopDir) { $directCandidates += (Join-Path $desktopDir 'SillyTavern') }
  if ($docsDir) { $directCandidates += (Join-Path $docsDir 'SillyTavern') }
  foreach ($drive in @('C:\', 'D:\', 'E:\', 'F:\')) {
    if (Test-Path -LiteralPath $drive) {
      $directCandidates += (Join-Path $drive 'SillyTavern')
      $directCandidates += (Join-Path $drive 'sillytavern')
    }
  }

  foreach ($c in $directCandidates) {
    & $tryAdd $c
  }

  $scanParents = @($env:USERPROFILE)
  if ($desktopDir) { $scanParents += $desktopDir }
  if ($docsDir) { $scanParents += $docsDir }
  foreach ($drive in @('C:\', 'D:\', 'E:\', 'F:\')) {
    if (Test-Path -LiteralPath $drive) { $scanParents += $drive }
  }

  foreach ($parent in $scanParents) {
    if (-not $parent -or -not (Test-Path -LiteralPath $parent -PathType Container)) { continue }
    $children = Get-ChildItem -LiteralPath $parent -Directory -ErrorAction SilentlyContinue
    foreach ($child in $children) {
      if ($child.Name -match '(?i)silly|tavern') {
        & $tryAdd $child.FullName
        & $tryAdd (Join-Path $child.FullName 'SillyTavern')
        & $tryAdd (Join-Path $child.FullName 'sillytavern')
      }
    }
  }

  return $found.ToArray()
}

function Normalize-UserPathInput {
  param([string]$Raw)
  if ($null -eq $Raw) { return '' }
  $trimmed = $Raw.Trim()
  if (($trimmed.StartsWith('"') -and $trimmed.EndsWith('"')) -or ($trimmed.StartsWith("'") -and $trimmed.EndsWith("'"))) {
    $trimmed = $trimmed.Substring(1, $trimmed.Length - 2).Trim()
  }
  return $trimmed
}

function Resolve-ExternalStRoot {
  param(
    [string]$ExplicitRoot = '',
    [bool]$NonInteractiveFlag = $false
  )
  $chosen = Normalize-UserPathInput -Raw $ExplicitRoot
  if (-not $chosen) {
    Write-Step $script:M.ext_scanning
    $detected = @(Find-ExistingSillyTavernDirs)
    if ($NonInteractiveFlag) {
      if ($detected.Count -eq 1) {
        $chosen = $detected[0]
        Write-Ok (Format-Msg $script:M.ext_auto_picked @($chosen))
      } else {
        throw $script:M.ext_non_interactive_need
      }
    } elseif ($detected.Count -gt 0) {
      Write-Host ''
      Write-SafeHost -Text $script:M.ext_found_title -Color 'Cyan'
      for ($idx = 0; $idx -lt $detected.Count; $idx++) {
        Write-Host ("  {0}) {1}" -f ($idx + 1), $detected[$idx])
      }
      Write-Host $script:M.ext_found_manual
      Write-Host ''
      $pick = (Read-Host $script:M.ext_choose_prompt).Trim()
      if (-not $pick) { $pick = '1' }
      if ($pick -eq '0') {
        $chosen = Normalize-UserPathInput -Raw (Read-Host $script:M.ext_input_prompt)
      } elseif ($pick -match '^\d+$') {
        $num = [int]$pick
        if ($num -ge 1 -and $num -le $detected.Count) {
          $chosen = $detected[$num - 1]
        } else {
          throw (Format-Msg $script:M.ext_choose_invalid @($pick))
        }
      } else {
        throw (Format-Msg $script:M.ext_choose_invalid @($pick))
      }
    } else {
      Write-WarnLine $script:M.ext_not_found_auto
      $chosen = Normalize-UserPathInput -Raw (Read-Host $script:M.ext_input_prompt)
    }
  }

  if (-not $chosen -or -not (Test-Path -LiteralPath $chosen -PathType Container)) {
    throw (Format-Msg $script:M.ext_dir_missing @($chosen))
  }
  $fullPath = [System.IO.Path]::GetFullPath($chosen).TrimEnd('\')
  if (-not (Test-SillyTavernRoot -Dir $fullPath)) {
    Write-WarnLine (Format-Msg $script:M.ext_dir_warn @($fullPath))
  }
  return $fullPath
}

function Record-ExternalStRoot {
  param([string]$StRoot)
  if ([string]::IsNullOrWhiteSpace($StRoot)) { return }
  $regFile = Get-ExternalRegistryFile
  $regDir = Split-Path -Parent $regFile
  if (-not (Test-Path -LiteralPath $regDir)) {
    New-Item -ItemType Directory -Path $regDir -Force | Out-Null
  }
  $items = New-Object System.Collections.Generic.List[string]
  $seen = New-Object System.Collections.Generic.HashSet[string]
  if (Test-Path -LiteralPath $regFile -PathType Leaf) {
    foreach ($line in [System.IO.File]::ReadAllLines($regFile, [System.Text.Encoding]::UTF8)) {
      $clean = $line.Trim()
      if ($clean -and $seen.Add($clean.ToLowerInvariant())) {
        $items.Add($clean)
      }
    }
  }
  $norm = [System.IO.Path]::GetFullPath($StRoot).TrimEnd('\')
  if ($seen.Add($norm.ToLowerInvariant())) {
    $items.Add($norm)
  }
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($regFile, (($items -join "`n") + "`n"), $utf8NoBom)
}

function Ensure-ExternalEnableServerPlugins {
  param(
    [string]$StRoot,
    [bool]$NonInteractiveFlag = $false
  )
  $cfgCandidates = @(
    (Join-Path $StRoot 'config.yaml'),
    (Join-Path $StRoot 'config\config.yaml')
  )
  $cfgPath = $null
  foreach ($c in $cfgCandidates) {
    if (Test-Path -LiteralPath $c -PathType Leaf) {
      $cfgPath = $c
      break
    }
  }
  if (-not $cfgPath) {
    Write-WarnLine $script:M.ext_cfg_missing
    return
  }

  $raw = [System.IO.File]::ReadAllText($cfgPath, [System.Text.Encoding]::UTF8)
  if ($raw -match '(?m)^\s*enableServerPlugins\s*:\s*true\b') {
    Write-Ok $script:M.ext_cfg_ok
    return
  }

  if ($NonInteractiveFlag) {
    Write-WarnLine $script:M.ext_cfg_noninteractive
    return
  }

  $ans = (Read-Host $script:M.ext_cfg_need_prompt).Trim()
  if ($ans -and $ans -notmatch '^(?i)y(es)?$') {
    Write-WarnLine $script:M.ext_cfg_skipped
    return
  }

  $bakPath = "$cfgPath.agy-bak"
  Copy-Item -LiteralPath $cfgPath -Destination $bakPath -Force
  if ($raw -match '(?m)^(\s*)enableServerPlugins\s*:.*$') {
    $updated = [System.Text.RegularExpressions.Regex]::Replace(
      $raw,
      '(?m)^(\s*)enableServerPlugins\s*:.*$',
      '${1}enableServerPlugins: true'
    )
  } else {
    $nl = if ($raw.Contains("`r`n")) { "`r`n" } else { "`n" }
    $suffix = if ($raw.EndsWith("`n")) { '' } else { $nl }
    $updated = $raw + $suffix + 'enableServerPlugins: true' + $nl
  }
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($cfgPath, $updated, $utf8NoBom)
  Write-Ok (Format-Msg $script:M.ext_cfg_updated @($bakPath))
}

function Remove-PathIfPresent {
  param([string]$TargetPath)
  if ([string]::IsNullOrWhiteSpace($TargetPath)) { return $false }
  if (-not (Test-Path -LiteralPath $TargetPath)) { return $false }
  Remove-Item -LiteralPath $TargetPath -Recurse -Force
  Write-Ok (Format-Msg $script:M.uninst_removed @($TargetPath))
  return $true
}

function Write-StandaloneStBat {
  param(
    [string]$TargetPath,
    [string]$ManagedDataDir,
    [int]$StPort = 18765
  )
  $stDir = Join-Path $ManagedDataDir 'sillytavern'
  $dataDir = Join-Path $ManagedDataDir 'tavern-data'
  $cfgPath = Join-Path $ManagedDataDir 'config.yaml'
  $cfgArg = ''
  if (Test-Path -LiteralPath $cfgPath -PathType Leaf) {
    $cfgArg = " --configPath `"$cfgPath`""
  }
  $lines = @(
    '@echo off',
    'chcp 65001 >nul',
    'setlocal',
    "set `"PATH=%ProgramFiles%\nodejs;%ProgramFiles%\Git\cmd;%PATH%`"",
    "cd /d `"$stDir`"",
    "echo $($script:M.bat_standalone_starting)",
    "echo http://127.0.0.1:$StPort/",
    "node server.js$cfgArg --dataRoot `"$dataDir`" --port $StPort",
    'if errorlevel 1 (',
    '  echo.',
    "  echo $($script:M.bat_failed)",
    '  pause',
    ')',
    'endlocal'
  )
  $content = ($lines -join "`r`n") + "`r`n"
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($TargetPath, $content, $utf8NoBom)
}

function Invoke-AgyTavernUninstall {
  param(
    [string]$InstallDir,
    [string]$ExplicitStRoot = '',
    [bool]$NonInteractiveFlag = $false,
    [bool]$RemoveManagedSt = $false
  )
  Write-Host ''
  Write-Step $script:M.uninst_start
  $removedAny = $false

  # 1. Remove Antigravity global plugin dir (never touches other plugins or ~/.gemini config).
  if (Remove-PathIfPresent -TargetPath (Get-GlobalPluginDir)) { $removedAny = $true }

  # 2. Remove Desktop shortcut bats created by this installer.
  $desktopDir = [Environment]::GetFolderPath('Desktop')
  if ($desktopDir -and (Test-Path -LiteralPath $desktopDir)) {
    foreach ($batName in @($script:M.bat_name_desktop, $script:M.bat_name_cli)) {
      if (Remove-PathIfPresent -TargetPath (Join-Path $desktopDir $batName)) { $removedAny = $true }
    }
  }

  # 3. Remove ONLY our two plugin folders from any attached external SillyTavern.
  $extRoots = New-Object System.Collections.Generic.List[string]
  $seenExt = New-Object System.Collections.Generic.HashSet[string]
  $regFile = Get-ExternalRegistryFile
  if (Test-Path -LiteralPath $regFile -PathType Leaf) {
    foreach ($line in [System.IO.File]::ReadAllLines($regFile, [System.Text.Encoding]::UTF8)) {
      $clean = $line.Trim()
      if ($clean -and $seenExt.Add($clean.ToLowerInvariant())) {
        $extRoots.Add($clean)
      }
    }
  }
  $explicitNorm = Normalize-UserPathInput -Raw $ExplicitStRoot
  if ($explicitNorm -and $seenExt.Add($explicitNorm.ToLowerInvariant())) {
    $extRoots.Add($explicitNorm)
  }
  foreach ($stRoot in $extRoots) {
    $srvDir = Join-Path $stRoot 'plugins\agy-tavern-bridge'
    $uiDir = Join-Path $stRoot 'data\default-user\extensions\agy-tavern-bridge-ui'
    if (Remove-PathIfPresent -TargetPath $srvDir) { $removedAny = $true }
    if (Remove-PathIfPresent -TargetPath $uiDir) { $removedAny = $true }
  }
  if (Remove-PathIfPresent -TargetPath $regFile) { $removedAny = $true }

  # 4. Detect standalone managed SillyTavern (mode 1 default path); default is KEEP, interactive asks user.
  $managedRoot = Get-ManagedPluginDataDir
  $cliRoot = Get-CliPluginDataDir
  $hasManagedSt = (Test-Path -LiteralPath (Join-Path $managedRoot 'sillytavern') -PathType Container) -or (Test-Path -LiteralPath (Join-Path $managedRoot 'tavern-data') -PathType Container)
  $keepManagedSt = -not $RemoveManagedSt
  if ($hasManagedSt -and -not $RemoveManagedSt -and -not $NonInteractiveFlag -and -not [Console]::IsInputRedirected) {
    Write-Host ''
    Write-Host (Format-Msg $script:M.uninst_managed_found @($managedRoot))
    $rawKeep = Read-Host $script:M.uninst_keep_prompt
    $keepAns = if ($null -ne $rawKeep) { $rawKeep.Trim() } else { '' }
    if ($keepAns -match '^(?i)n(o)?$') {
      $keepManagedSt = $false
    }
  }

  if ($hasManagedSt -and -not $keepManagedSt) {
    if (Remove-PathIfPresent -TargetPath $managedRoot) { $removedAny = $true }
    if (Remove-PathIfPresent -TargetPath $cliRoot) { $removedAny = $true }
  } else {
    foreach ($dataDir in @($managedRoot, $cliRoot)) {
      $mSrv = Join-Path $dataDir 'sillytavern\plugins\agy-tavern-bridge'
      $mUi = Join-Path $dataDir 'tavern-data\default-user\extensions\agy-tavern-bridge-ui'
      if (Remove-PathIfPresent -TargetPath $mSrv) { $removedAny = $true }
      if (Remove-PathIfPresent -TargetPath $mUi) { $removedAny = $true }
    }
  }

  # 5. Remove cloned plugin repo dir ONLY if confirmed to be our plugin repo.
  if ($InstallDir -and (Test-Path -LiteralPath $InstallDir -PathType Container)) {
    $hasManifest = Test-Path -LiteralPath (Join-Path $InstallDir 'plugin.json') -PathType Leaf
    $hasScript = Test-Path -LiteralPath (Join-Path $InstallDir 'scripts\setup-windows.ps1') -PathType Leaf
    if ($hasManifest -or $hasScript) {
      $fullInstall = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
      $fullCwd = [System.IO.Path]::GetFullPath((Get-Location).Path).TrimEnd('\')
      if ($fullCwd.ToLowerInvariant().StartsWith($fullInstall.ToLowerInvariant())) {
        Set-Location -LiteralPath $env:USERPROFILE
      }
      try {
        if (Remove-PathIfPresent -TargetPath $fullInstall) { $removedAny = $true }
      } catch {
        Write-WarnLine (Format-Msg $script:M.uninst_repo_locked @($fullInstall))
      }
    } else {
      Write-WarnLine (Format-Msg $script:M.uninst_skip_repo @($InstallDir))
    }
  }

  if (-not $removedAny) {
    Write-Step $script:M.uninst_nothing
  }
  Write-Host ''
  if ($hasManagedSt -and -not $keepManagedSt) {
    Write-Ok $script:M.uninst_done_with_st
  } else {
    Write-Ok $script:M.uninst_done
    $stEntry = Join-Path $managedRoot 'sillytavern\server.js'
    if ($hasManagedSt -and (Test-Path -LiteralPath $stEntry -PathType Leaf)) {
      $standaloneBat = Join-Path $managedRoot $script:M.bat_name_cli
      Write-StandaloneStBat -TargetPath $standaloneBat -ManagedDataDir $managedRoot -StPort 18765
      if ($desktopDir -and (Test-Path -LiteralPath $desktopDir)) {
        $desktopStandaloneBat = Join-Path $desktopDir $script:M.bat_name_cli
        Write-StandaloneStBat -TargetPath $desktopStandaloneBat -ManagedDataDir $managedRoot -StPort 18765
        Write-Ok (Format-Msg $script:M.uninst_kept_bat @($desktopStandaloneBat))
      } else {
        Write-Ok (Format-Msg $script:M.uninst_kept_bat @($standaloneBat))
      }
    }
    $managedData = Join-Path $managedRoot 'tavern-data'
    if (Test-Path -LiteralPath $managedData -PathType Container) {
      Write-Host (Format-Msg $script:M.uninst_data_note @($managedData))
    }
  }
}

function Write-LauncherBat {
  param(
    [string]$TargetPath,
    [string]$RepoDir,
    [int]$CustomPort = 0
  )
  $portArg = ''
  if ($CustomPort -ge 1 -and $CustomPort -le 65535) {
    $portArg = " --port $CustomPort"
  }
  $lines = @(
    '@echo off',
    'chcp 65001 >nul',
    'setlocal',
    "set `"PATH=%LOCALAPPDATA%\agy\bin;%ProgramFiles%\nodejs;%ProgramFiles%\Git\cmd;%PATH%`"",
    "cd /d `"$RepoDir`"",
    "echo $($script:M.bat_starting)",
    "node dist\launcher\index.mjs --headless-acp$portArg",
    'if errorlevel 1 (',
    '  echo.',
    "  echo $($script:M.bat_failed)",
    '  pause',
    ')',
    'endlocal'
  )
  $content = ($lines -join "`r`n") + "`r`n"
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($TargetPath, $content, $utf8NoBom)
}

function Test-PortInUse {
  param([int]$Port)
  try {
    $props = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties()
    foreach ($ep in $props.GetActiveTcpListeners()) {
      if ($ep.Port -eq $Port) { return $true }
    }
  } catch {
  }
  $listener = $null
  try {
    $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)
    $listener.Start()
    return $false
  } catch {
    return $true
  } finally {
    if ($listener) {
      try { $listener.Stop() } catch {}
    }
  }
}

function Get-RandomHighPort {
  for ($attempt = 0; $attempt -lt 50; $attempt++) {
    $p = Get-Random -Minimum 10001 -Maximum 60000
    if (-not (Test-PortInUse -Port $p)) {
      return $p
    }
  }
  return 18765
}

function Resolve-StandalonePort {
  param(
    [int]$PresetPort = 0,
    [bool]$NonInteractiveFlag = $false
  )
  if ($NonInteractiveFlag -or [Console]::IsInputRedirected) {
    if ($PresetPort -ge 1 -and $PresetPort -le 65535) {
      return $PresetPort
    }
    return (Get-RandomHighPort)
  }

  if ($PresetPort -ge 1 -and $PresetPort -le 65535) {
    if (-not (Test-PortInUse -Port $PresetPort)) {
      return $PresetPort
    }
    Write-WarnLine (Format-Msg $script:M.port_conflict @($PresetPort))
  }

  while ($true) {
    $raw = Read-Host $script:M.port_prompt
    $val = if ($null -ne $raw) { $raw.Trim() } else { '' }
    if (-not $val) {
      return (Get-RandomHighPort)
    }
    if ($val -notmatch '^\d+$') {
      Write-WarnLine (Format-Msg $script:M.port_err @($val))
      continue
    }
    $num = [int]$val
    if ($num -lt 1 -or $num -gt 65535) {
      Write-WarnLine (Format-Msg $script:M.port_err @($val))
      continue
    }
    if (Test-PortInUse -Port $num) {
      Write-WarnLine (Format-Msg $script:M.port_conflict @($num))
      continue
    }
    return $num
  }
}

function Get-ExternalStPort {
  param([string]$StRoot)
  foreach ($c in @((Join-Path $StRoot 'config.yaml'), (Join-Path $StRoot 'config\config.yaml'))) {
    if (Test-Path -LiteralPath $c -PathType Leaf) {
      try {
        $raw = [System.IO.File]::ReadAllText($c, [System.Text.Encoding]::UTF8)
        if ($raw -match '(?m)^\s*port\s*:\s*(\d+)\b') {
          return [int]$Matches[1]
        }
      } catch {
      }
    }
  }
  return 8000
}

function Write-ManagedPathsSummary {
  param([string]$RepoDir)
  $pluginData = Get-ManagedPluginDataDir
  $stApp = Join-Path $pluginData 'sillytavern'
  $stData = Join-Path $pluginData 'tavern-data'
  Write-Host ''
  Write-SafeHost -Text $script:M.paths_title -Color 'Cyan'
  Write-Host (Format-Msg $script:M.path_repo @($RepoDir))
  Write-Host (Format-Msg $script:M.path_st_app @($stApp))
  Write-Host (Format-Msg $script:M.path_st_data @($stData))
}

function Parse-SetupArgs {
  param([object[]]$RawArgs = @())
  $opts = @{
    RepoUrl = ''
    InstallDir = ''
    Mode = ''
    StRoot = ''
    Port = 0
    Proxy = ''
    NonInteractive = $false
    Help = $false
  }
  $i = 0
  while ($i -lt $RawArgs.Count) {
    $tok = [string]$RawArgs[$i]
    switch -Regex ($tok) {
      '^(-h|--help|-Help)$' { $opts.Help = $true; $i++ }
      '^(-NonInteractive|--non-interactive|-y)$' { $opts.NonInteractive = $true; $i++ }
      '^(-Uninstall|--uninstall)$' { $opts.Mode = 'uninstall'; $i++ }
      '^(-RepoUrl|--repo)$' {
        if ($i + 1 -ge $RawArgs.Count) { throw "Missing value for $tok" }
        $opts.RepoUrl = [string]$RawArgs[$i + 1]; $i += 2
      }
      '^(-InstallDir|--dir)$' {
        if ($i + 1 -ge $RawArgs.Count) { throw "Missing value for $tok" }
        $opts.InstallDir = [string]$RawArgs[$i + 1]; $i += 2
      }
      '^(-Mode|--mode)$' {
        if ($i + 1 -ge $RawArgs.Count) { throw "Missing value for $tok" }
        $opts.Mode = [string]$RawArgs[$i + 1]; $i += 2
      }
      '^(-StRoot|--st-root)$' {
        if ($i + 1 -ge $RawArgs.Count) { throw "Missing value for $tok" }
        $opts.StRoot = [string]$RawArgs[$i + 1]; $i += 2
      }
      '^(-Port|--port)$' {
        if ($i + 1 -ge $RawArgs.Count) { throw "Missing value for $tok" }
        $opts.Port = [int]$RawArgs[$i + 1]; $i += 2
      }
      '^(-Proxy|--proxy)$' {
        if ($i + 1 -ge $RawArgs.Count) { throw "Missing value for $tok" }
        $opts.Proxy = [string]$RawArgs[$i + 1]; $i += 2
      }
      default { $i++ }
    }
  }
  return $opts
}

function Invoke-AgyTavernSetup {
  param([object[]]$RawArgs = @())

  $opts = Parse-SetupArgs -RawArgs $RawArgs
  if ($opts.Help) {
    Write-Host $script:M.help_text
    return
  }

  $RepoUrl = $opts.RepoUrl
  if (-not $RepoUrl) { $RepoUrl = $env:AGY_TAVERN_REPO_URL }
  if (-not $RepoUrl) { $RepoUrl = 'https://github.com/Stalker457/antigravity-tavern-plugin.git' }

  $InstallDir = $opts.InstallDir
  if (-not $InstallDir) { $InstallDir = $env:AGY_TAVERN_INSTALL_DIR }
  if (-not $InstallDir) { $InstallDir = Join-Path $env:USERPROFILE 'antigravity-tavern-plugin' }

  $Mode = $opts.Mode
  if (-not $Mode) { $Mode = $env:AGY_TAVERN_MODE }

  $StRoot = $opts.StRoot
  if (-not $StRoot) { $StRoot = $env:AGY_TAVERN_ST_ROOT }

  $Port = [int]$opts.Port
  if ($Port -le 0 -and $env:AGY_TAVERN_PORT -match '^\d+$') {
    $Port = [int]$env:AGY_TAVERN_PORT
  }
  if ($Port -lt 0 -or $Port -gt 65535) {
    throw (Format-Msg $script:M.port_err @($Port))
  }

  $Proxy = $opts.Proxy
  if (-not $Proxy) { $Proxy = $env:AGY_TAVERN_PROXY }

  $NonInteractiveFlag = [bool]$opts.NonInteractive
  if (-not $NonInteractiveFlag -and $env:AGY_TAVERN_NON_INTERACTIVE -eq '1') {
    $NonInteractiveFlag = $true
  }

  if ($Proxy) {
    $env:HTTP_PROXY = $Proxy
    $env:HTTPS_PROXY = $Proxy
    $env:NO_PROXY = 'localhost,127.0.0.1,::1'
    Write-Step (Format-Msg $script:M.proxy_set @($Proxy))
  }

  $selectedMode = if ($Mode) { $Mode.Trim().ToLowerInvariant() } else { '' }
  if (-not $selectedMode) {
    if ($NonInteractiveFlag) {
      $selectedMode = 'cli'
    } else {
      Write-Host ''
      Write-SafeHost -Text $script:M.menu_title -Color 'Cyan'
      Write-Host $script:M.menu_opt1
      Write-Host $script:M.menu_opt2
      Write-Host $script:M.menu_opt3
      Write-Host $script:M.menu_opt4
      Write-Host ''
      $choice = (Read-Host $script:M.menu_prompt).Trim()
      switch ($choice) {
        ''  { $selectedMode = 'cli' }
        '1' { $selectedMode = 'cli' }
        '2' { $selectedMode = 'external' }
        '3' { $selectedMode = 'desktop' }
        '4' { $selectedMode = 'uninstall' }
        default { throw (Format-Msg $script:M.menu_invalid @($choice)) }
      }
    }
  }
  if ($selectedMode -notin @('desktop', 'cli', 'external', 'uninstall')) {
    throw (Format-Msg $script:M.mode_err @($selectedMode))
  }

  Write-Step (Format-Msg $script:M.mode_summary @($selectedMode, $InstallDir))

  if ($selectedMode -eq 'uninstall') {
    Invoke-AgyTavernUninstall -InstallDir $InstallDir -ExplicitStRoot $StRoot -NonInteractiveFlag $NonInteractiveFlag
    return
  }

  $resolvedStRoot = ''
  if ($selectedMode -eq 'external') {
    $resolvedStRoot = Resolve-ExternalStRoot -ExplicitRoot $StRoot -NonInteractiveFlag $NonInteractiveFlag
  } else {
    $Port = Resolve-StandalonePort -PresetPort $Port -NonInteractiveFlag $NonInteractiveFlag
  }

  Ensure-NodeJs
  Ensure-Git
  Ensure-AgyCli | Out-Null

  if ($selectedMode -eq 'desktop' -and -not (Test-AntigravityDesktopInstalled)) {
    Write-WarnLine $script:M.desktop_missing_1
    Write-WarnLine $script:M.desktop_missing_2
  }

  if (Test-Path -LiteralPath (Join-Path $InstallDir '.git')) {
    Write-Step (Format-Msg $script:M.repo_updating @($InstallDir))
    try {
      & git.exe -C $InstallDir pull --ff-only
    } catch {
      Write-WarnLine $script:M.repo_pull_warn
    }
  } else {
    Write-Step (Format-Msg $script:M.repo_cloning @($RepoUrl))
    & git.exe clone $RepoUrl $InstallDir
    if ($LASTEXITCODE -ne 0) {
      throw (Format-Msg $script:M.repo_clone_err @($LASTEXITCODE))
    }
  }

  Push-Location -LiteralPath $InstallDir
  try {
    Write-Step $script:M.npm_installing
    & npm.cmd install
    if ($LASTEXITCODE -ne 0) {
      throw (Format-Msg $script:M.npm_install_err @($LASTEXITCODE))
    }

    if ($selectedMode -eq 'desktop') {
      Write-Step $script:M.deploy_running
      & npm.cmd run deploy
      if ($LASTEXITCODE -ne 0) {
        throw (Format-Msg $script:M.deploy_err @($LASTEXITCODE))
      }
      $batName = $script:M.bat_name_desktop
    } elseif ($selectedMode -eq 'cli') {
      Write-Step $script:M.build_running
      & npm.cmd run build
      if ($LASTEXITCODE -ne 0) {
        throw (Format-Msg $script:M.build_err @($LASTEXITCODE))
      }
      & node.exe dist\launcher\index.mjs --install-only
      if ($LASTEXITCODE -ne 0) {
        throw (Format-Msg $script:M.st_install_err @($LASTEXITCODE))
      }
      $batName = $script:M.bat_name_cli
    } else {
      Write-Step $script:M.build_only_running
      & npm.cmd run build
      if ($LASTEXITCODE -ne 0) {
        throw (Format-Msg $script:M.build_err @($LASTEXITCODE))
      }
      Write-Step (Format-Msg $script:M.ext_exporting @($resolvedStRoot))
      & node.exe scripts\export-st-bundle.mjs --st-root $resolvedStRoot
      if ($LASTEXITCODE -ne 0) {
        throw (Format-Msg $script:M.ext_export_err @($LASTEXITCODE))
      }
      Record-ExternalStRoot -StRoot $resolvedStRoot
      Ensure-ExternalEnableServerPlugins -StRoot $resolvedStRoot -NonInteractiveFlag $NonInteractiveFlag
      $batName = ''
    }

    if ($batName) {
      $repoBat = Join-Path $InstallDir $batName
      Write-LauncherBat -TargetPath $repoBat -RepoDir $InstallDir -CustomPort $Port
      Write-Ok (Format-Msg $script:M.bat_repo_ok @($repoBat))

      $desktopDir = [Environment]::GetFolderPath('Desktop')
      if ($desktopDir -and (Test-Path -LiteralPath $desktopDir)) {
        $desktopBat = Join-Path $desktopDir $batName
        Write-LauncherBat -TargetPath $desktopBat -RepoDir $InstallDir -CustomPort $Port
        Write-Ok (Format-Msg $script:M.bat_desktop_ok @($desktopBat))
      }
    }
  } finally {
    Pop-Location
  }

  Write-Host ''
  Write-Ok $script:M.done_banner
  $displayPort = if ($Port -gt 0) { $Port } else { 18765 }
  if ($selectedMode -eq 'desktop') {
    Write-Ok (Format-Msg $script:M.done_url @($displayPort))
    Write-Host $script:M.done_desktop_1
    Write-Host $script:M.done_desktop_2
    Write-Host $script:M.done_common_2
    Write-Host $script:M.done_common_3
    Write-ManagedPathsSummary -RepoDir $InstallDir
  } elseif ($selectedMode -eq 'cli') {
    Write-Ok (Format-Msg $script:M.done_url @($displayPort))
    Write-Host $script:M.done_cli_1
    Write-Host $script:M.done_common_2
    Write-Host $script:M.done_common_3
    Write-ManagedPathsSummary -RepoDir $InstallDir
  } else {
    $srvTarget = Join-Path $resolvedStRoot 'plugins\agy-tavern-bridge\index.mjs'
    $uiTarget = Join-Path $resolvedStRoot 'data\default-user\extensions\agy-tavern-bridge-ui'
    $extPort = Get-ExternalStPort -StRoot $resolvedStRoot
    Write-Ok (Format-Msg $script:M.done_ext_url @($extPort))
    Write-Host (Format-Msg $script:M.done_ext_1 @($resolvedStRoot))
    Write-Host (Format-Msg $script:M.done_ext_2 @($srvTarget))
    Write-Host (Format-Msg $script:M.done_ext_3 @($uiTarget))
    Write-Host $script:M.done_ext_4
  }
}

if ($env:AGY_TAVERN_SETUP_LOAD_ONLY -ne '1') {
  Invoke-AgyTavernSetup -RawArgs $args
}
