// Generated runtime for graph-confirmed in-URL transitions. Only relative
// generated .html targets are accepted; arbitrary page data cannot turn this
// handler into an external navigation.
export function buildStateNavigationRuntime() {
  return `(function () {
  "use strict";
  function targetOf(node) {
    while (node && node !== document && !node.getAttribute) node = node.parentNode;
    if (!node || !node.closest) return null;
    var control = node.closest("[data-state-target]");
    if (!control) return null;
    var target = control.getAttribute("data-state-target") || "";
    var path = target.split(/[?#]/)[0];
    if (!path || path.charAt(0) === "/" || path.indexOf("\\\\") >= 0 || /^[a-z][a-z0-9+.-]*:/i.test(path)) return null;
    var parts = path.split("/");
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i] || parts[i] === "." || parts[i] === ".." || !/^[a-z0-9_.-]+$/i.test(parts[i])) return null;
    }
    return /\\.html$/i.test(path) ? target : null;
  }
  document.addEventListener("click", function (event) {
    var target = targetOf(event.target);
    if (!target) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    window.location.assign(target);
  }, true);
})();`;
}
