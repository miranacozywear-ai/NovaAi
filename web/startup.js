(function () {
  'use strict';
  var start = Date.now(), done = false;
  function finish() {
    if (done) return;
    done = true;
    setTimeout(function () {
      var e = document.getElementById('startup');
      if (!e) return;
      e.classList.add('leaving');
      setTimeout(function () { e.hidden = true; }, 360);
    }, Math.max(0, 520 - (Date.now() - start)));
  }
  window.zandilaStartupDone = finish;
  var el = document.getElementById('startup');
  if (el) el.onclick = finish;
  setTimeout(finish, 5000);
})();
