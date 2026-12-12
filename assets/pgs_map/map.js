/* pgs map -- the whole UI logic of the world map.
   The bridge is `PGS` (MapBridge.java). Every call through it is guarded:
   before native registration flips, the buttons stay hidden and taps do
   nothing -- the map still renders, from the shipped pack. */
'use strict';

var TSQ = { lat: 40.75800, lng: -73.98550, zoom: 16 };   // the fixed baseline
var HOME_ZOOM = 16;
var REFRESH_MS = 3000;   // fixed auto-refresh: landmarks + position + favourites

var map = L.map('map', { zoomControl: false, attributionControl: true, closePopupOnClick: false })
           .setView([TSQ.lat, TSQ.lng], TSQ.zoom);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; OpenStreetMap contributors'
}).addTo(map);

var playerPos = null;       // latest pos from state
var posMarker = null;       // the synthetic position
var routeLine = null;       // L.polyline of the active Auto Walk / in-game route
var routeTip = null;        // marker on the next waypoint of that route
var favMarkers = {};        // id -> L.circleMarker
var favByIdx = [];          // state.fav order for popup click handlers
var activePin = null;       // { marker, lat, lng, fav, info }
var pinCdTimer = null;      // 1 s countdown tick while a raid / Max Battle dialog is open
var chooserHits = [];       // nearby POI hits when a tap lands on overlapping markers

function registered() { return window.PGS && window.PGS.queryPointJson ? true : false; }

var toastTimer = null;
function toast(msg, ms) {
  var t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { t.classList.remove('show'); }, ms || 2600);
}

/* ---- keyboard ------------------------------------------------------------
    Tapping the search box focuses it and raises the soft keyboard. A tap or
    swipe on the map does NOT steal focus by itself, so without this the
    keyboard stays up and covers the pin dialog with no way out except the
    system back key. Blur whatever holds focus before any map gesture. */
function dismissKeyboard() {
  try {
    var ae = document.activeElement;
    if (ae && ae.blur) ae.blur();
  } catch (e) {}
  try {
    var s = document.getElementById('search-input');
    if (s && s.blur && s !== document.activeElement) s.blur();
  } catch (e2) {}
}

/* ---- pin marker & popup -------------------------------------------------- */

var PIN_SVG = '<svg width="30" height="42" viewBox="0 0 30 42" fill="none" xmlns="http://www.w3.org/2000/svg">' +
  '<filter id="pgs-shadow" x="-20%" y="-10%" width="140%" height="130%">' +
    '<feDropShadow dx="0" dy="2" stdDeviation="2.5" flood-color="#000" flood-opacity="0.55"/>' +
  '</filter>' +
  '<path d="M15 1C7.268 1 1 7.268 1 15c0 10.5 14 26 14 26s14-15.5 14-26c0-7.732-6.268-14-14-14z" fill="#ef4444" stroke="#b91c1c" stroke-width="1.5" filter="url(#pgs-shadow)"/>' +
  '<circle cx="15" cy="15" r="5" fill="#ffffff"/>' +
'</svg>';

var pinIcon = L.divIcon({
  className: 'pgs-pin',
  html: PIN_SVG,
  iconSize: [30, 42],
  iconAnchor: [15, 42],
  popupAnchor: [0, -42]
});

var lastPinTime = 0;

function removePin() {
  var had = !!activePin || chooserHits.length > 0;
  if (pinCdTimer) { clearInterval(pinCdTimer); pinCdTimer = null; }
  if (activePin) {
    if (activePin.marker) {
      map.closePopup();
      map.removeLayer(activePin.marker);
    }
    activePin = null;
  }
  if (chooserHits.length) {
    chooserHits = [];
    map.closePopup();
  }
  if (had) lastPinTime = Date.now();
}

/* The nearby chooser shares the pin's lifetime: any action that closes a pin
 * (a new tap, a walk/teleport, a map tap-away) also drops the hit list. */
function clearChooser() {
  if (!chooserHits.length) return;
  chooserHits = [];
  map.closePopup();
}

function fmtCooldown(s) {
  if (!(s > 0)) return 'no cooldown';
  // Under a minute show seconds; otherwise round minutes UP so a short wait
  // never reads shorter than it is (45 s used to show as "1 m", 20 s as "0 m").
  if (s < 60) return 'cooldown ' + Math.ceil(s) + ' s';
  var h = Math.floor(s / 3600), m = Math.ceil((s % 3600) / 60);
  if (m === 60) { h++; m = 0; }
  return h ? 'cooldown ' + h + ' h ' + m + ' m' : 'cooldown ' + m + ' m';
}

function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
                  .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function queryCoords(lat, lng) {
  if (!registered()) {
    return { lat: lat, lng: lng, valid: false, km: 0, cooldown_s: 0, fav: false };
  }
  try {
    var raw = PGS.queryPointJson(lat, lng);
    var p = JSON.parse(raw);
    if (typeof p.lat === 'number') return p;
  } catch (e) {}
  return null;
}

/* Boss block at the top of a raid / Max Battle dialog: sprite, species, the
 * battle kind + tier, a live countdown and the lobby size. info comes from
 * poiInfo(); the countdown span is rewritten by tickPinCountdown(). */
function pinTimeText(info) {
  var hatch = eggHatchMs(info.state, info.startMs);
  if (hatch) return 'Hatches in ' + fmtRemain(poiRemaining(hatch));
  if (!(info.endMs > 0)) return '';
  var left = poiRemaining(info.endMs);
  return left > 0 ? fmtRemain(left) + ' left' : 'Ended';
}

function bossHtml(info) {
  var spr = info.sprite
    ? '<img class="pin-boss-sprite" src="' + info.sprite + '" alt="">' : '';
  var time = pinTimeText(info);
  var ends = info.endMs > 0 ? ' • ends ' + fmtClock(info.endMs) : '';
  var lob = hasLobby(info.players)
    ? '<div class="pin-boss-lobby">👥 ' + lobbyText(info.players) + '</div>' : '';
  return '<div class="pin-boss">' + spr +
    '<div class="pin-boss-text">' +
      '<div class="pin-boss-name">' + escHtml(info.title) + '</div>' +
      '<div class="pin-boss-tier">' + escHtml(info.sub) + '</div>' +
      (time ? '<div class="pin-boss-time"><span id="pin-cd">' + time + '</span>' +
              escHtml(ends) + '</div>' : '') +
      lob +
    '</div></div>';
}

function tickPinCountdown() {
  if (!activePin || !activePin.info) return;
  var el = document.getElementById('pin-cd');
  if (el) el.textContent = pinTimeText(activePin.info);
}

/* info (optional): a raid / Max Battle boss block for the dialog header;
 * label then names the place it sits on ("Power Spot", "Gym • Valor"). */
function setPin(lat, lng, label, info) {
  removePin();

  var p = queryCoords(lat, lng);
  if (!p) {
    toast('query refused');
    return;
  }

  var metaText = p.valid
    ? p.km.toFixed(2) + ' km \u2022 ' + fmtCooldown(p.cooldown_s)
    : 'distance unknown (no position yet)';

  var favClass = p.fav ? 'pin-btn pin-btn-fav faved' : 'pin-btn pin-btn-fav';
  var favLabel = p.fav ? '\u2605 Saved' : '\u2605 Fav';

  var labelRow = label
    ? '<div class="pin-label">' + escHtml(label) + '</div>'
    : '';

  var content = '<div class="pin-dialog">' +
    (info ? bossHtml(info) : '') +
    '<div class="pin-header">' +
      labelRow +
      '<div class="pin-coords">' + lat.toFixed(5) + ', ' + lng.toFixed(5) + '</div>' +
      '<div class="pin-meta">' + metaText + '</div>' +
    '</div>' +
    '<div class="pin-actions">' +
      '<button id="btn-fav" class="' + favClass + '">' + favLabel + '</button>' +
      '<button id="btn-walk" class="pin-btn pin-btn-walk">\uD83D\uDEB6 Walk</button>' +
      '<button id="btn-tp" class="pin-btn pin-btn-tp">\u2708 Teleport</button>' +
    '</div>' +
  '</div>';

  var marker = L.marker([lat, lng], { icon: pinIcon }).addTo(map);
  marker.on('click', function (e) {
    if (L.DomEvent && L.DomEvent.stopPropagation) L.DomEvent.stopPropagation(e);
  });
  marker.bindPopup(content, {
    closeButton: false,
    autoPan: true,
    autoPanPaddingTopLeft: [20, 110],
    autoPanPaddingBottomRight: [20, 40]
  });
  marker.openPopup();

  activePin = { marker: marker, lat: lat, lng: lng, fav: !!p.fav, info: info || null };
  if (info && (info.endMs > 0 || info.startMs > 0)) {
    pinCdTimer = setInterval(tickPinCountdown, 1000);
  }

  var bFav = document.getElementById('btn-fav');
  if (bFav) {
    bFav.onclick = function (ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      if (window.PGS) PGS.action(0, lat, lng);
      activePin.fav = !activePin.fav;
      bFav.className = activePin.fav ? 'pin-btn pin-btn-fav faved' : 'pin-btn pin-btn-fav';
      bFav.textContent = activePin.fav ? '\u2605 Saved' : '\u2605 Fav';
      setTimeout(refresh, 400);
    };
  }

  var bWalk = document.getElementById('btn-walk');
  if (bWalk) {
    bWalk.onclick = function (ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      if (window.PGS) PGS.action(1, lat, lng);
      removePin();
      startWalkTrack(lat, lng);
      setTimeout(refresh, 800);
    };
  }

  var bTp = document.getElementById('btn-tp');
  if (bTp) {
    bTp.onclick = function (ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      if (!bTp.classList.contains('armed')) {
        bTp.classList.add('armed');
        bTp.textContent = '\u2708 Confirm?';
        toast('tap again to confirm', 1800);
        return;
      }
      bTp.classList.remove('armed');
      if (window.PGS) PGS.action(2, lat, lng);
      // Close the overlay so the result is visible: map jumps commit through
      // the pre-confirmed native path (no modal), cheap or far.
      // Do NOT refresh here: state still reports the pre-jump position until
      // the pusher lands, which is what stranded reopens mid-sea.
      // The cap still jumps now, so the tap visibly took effect even if the
      // overlay lingers a frame or two before it closes.
      stopWalkTrack();
      drawPos({ valid: true, lat: lat, lng: lng }, true);
      removePin();
      if (window.PGS) PGS.close();
    };
  }
}

/* ---- player & favorite markers ------------------------------------------- */

/* Player marker: operator-supplied Poke cap over a cyan pulse ring (source
 * art map-player-marker-icon-*.svg, 1024 viewBox). Its facing cone was cut,
 * the two rings redrawn as ellipses to close the gaps the cone left, and the
 * viewBox cropped to the art around the ring centre (513,597) so iconAnchor
 * sits on the spoofed position. */
var PLAYER_SVG =
 '<svg viewBox="329 448 368 230" width="100%" height="100%">' +
 '<ellipse cx="513" cy="597" rx="176" ry="72" fill="none" stroke="#06E2F2" stroke-width="8"/>' +
 '<ellipse cx="511" cy="600" rx="154.5" ry="58.5" fill="none" stroke="#06E2F2" stroke-width="7"/>' +
 '<path fill="#EEF5F6" d="M429.7 554.9C429 555.4 428.3 556 427.5 556.3C422.2 561 414 566.1 408.1 570.3C403.4 573.6 398.8 577.2 394.2 580.5C393 581.7 388.6 584.6 387 585.6C384.3 587.5 381.9 589.3 379.4 591.3C380.2 593.8 380.6 596.2 381.1 598.7C385.2 603.3 389.1 604.3 395.3 604.5C406.1 604.9 418 602.6 428.7 600.8C445.5 607.3 464 626.5 483.1 630.3C483.6 630.2 485.4 630.1 485.4 629.3C485 628.8 484.2 628.6 483.7 628.1C483.6 627.2 494 624.9 495.3 624.5C497 624.1 498.9 623.8 500.7 623.5C500.9 623.3 501.2 623.2 501.5 623.1C506.3 622 511.1 619.3 515.4 617.7C525.9 611.7 533.3 607.6 543.1 600.2C545.4 599.7 545.3 599 545.8 600.8C545.9 600.8 546 600.7 546.2 600.7C546.2 600.6 546.3 600.6 546.4 600.6C547.2 603.4 543.8 602.2 544.2 607.5C549.6 603.9 569.1 587.5 573.6 583C580 582.9 603.9 582.9 608.7 577.6C610.5 575.4 611.4 553.1 613.6 551.1C614.7 551.1 615.8 551.2 616.9 551.4L616.4 551.2C615.6 550.9 613.3 550.4 612.9 550.1C612.8 549.9 613 540.1 613 538.8C613 538.3 613 537.7 613 537.2C611.9 529.3 610.8 522.2 607.8 514.7C606.4 511.1 601.8 504.8 601.3 501.4L600.7 501.7C598.1 498.4 595.9 494.9 593.2 491.9C577.5 474 559.1 466.1 535.9 462.8C531.2 450 512 452.4 507.2 463.4C503.7 464 500.2 464.6 496.7 465.3C462.1 472 440.4 496.7 435.2 531.4C434.8 534.2 434.3 537.1 433.8 539.9C433.5 543.8 433 552.7 429.7 554.9Z"/>' +
 '<path fill="#3E3F48" d="M507.2 463.4C512 452.4 531.2 450 535.9 462.8C559.1 466.1 577.5 474 593.2 491.9C595.9 494.9 598.1 498.4 600.7 501.7L601.3 501.4C601.8 504.8 606.4 511.1 607.8 514.7C610.8 522.2 611.9 529.3 613 537.2C613 537.7 613 538.3 613 538.8C613 540.1 612.8 549.9 612.9 550.1C613.3 550.4 615.6 550.9 616.4 551.2L616.9 551.4C615.8 551.2 614.7 551.1 613.6 551.1C611.4 553.1 610.5 575.4 608.7 577.6C603.9 582.9 580 582.9 573.6 583C569.1 587.5 549.6 603.9 544.2 607.5C543.8 602.2 547.2 603.4 546.4 600.6C546.3 600.6 546.2 600.6 546.2 600.7C546 600.7 545.9 600.8 545.8 600.8C545.3 599 545.4 599.7 543.1 600.2C533.3 607.6 525.9 611.7 515.4 617.7C511.1 619.3 506.3 622 501.5 623.1C501.2 623.2 500.9 623.3 500.7 623.5C498.9 623.8 497 624.1 495.3 624.5C494 624.9 483.6 627.2 483.7 628.1C484.2 628.6 485 628.8 485.4 629.3C485.4 630.1 483.6 630.2 483.1 630.3C464 626.5 445.5 607.3 428.7 600.8C418 602.6 406.1 604.9 395.3 604.5C389.1 604.3 385.2 603.3 381.1 598.7C380.6 596.2 380.2 593.8 379.4 591.3C381.9 589.3 384.3 587.5 387 585.6C388.6 584.6 393 581.7 394.2 580.5C398.8 577.2 403.4 573.6 408.1 570.3C414 566.1 422.2 561 427.5 556.3C428.3 556 429 555.4 429.7 554.9C433 552.7 433.5 543.8 433.8 539.9C434.3 537.1 434.8 534.2 435.2 531.4C440.4 496.7 462.1 472 496.7 465.3C500.2 464.6 503.7 464 507.2 463.4ZM505.5 567.6C511.4 568.7 518.4 570.3 524.3 571.8C527.9 572.4 545 574.6 546.9 575.3L548.8 574.9L550.1 575C552.4 575.5 553.2 576.1 555.1 574.5C555 574.6 556.3 561 556.4 559.8C557.1 552.7 557.5 545.7 557.7 538.7C558.5 508.9 548.9 494.8 529.1 473.8C527.7 474.1 526.4 474.3 524.9 474.4C518.2 475 514.6 474.6 509.3 470.1C496.6 470.9 484.2 474.7 473.3 481.3C471.8 481.8 469.3 483.9 467.7 484.8C447.9 500 443.7 520.3 439.6 543.9C439.6 544.1 439.5 545.3 439.5 545.5L439.5 545.8C438.9 547.3 438.6 549.4 438.3 550.9C446.6 551 456.4 552 464.2 554.7C476.7 557.8 494.1 565.8 505.5 567.6ZM413 595.3C410.4 594.7 388.9 592.8 388.6 596.3C388.5 598.6 401.1 597.8 402.5 598C406.2 598.2 409.8 597.5 413.3 597.4C418.5 596.6 416.8 596.2 413 595.3ZM527.4 462.8C523.6 460.4 521.1 463.2 520.3 462.7C519.2 461.9 518.5 461.1 517.4 463C513.8 466.2 515.1 466.7 519.7 465.9C520.5 465.8 521.3 465.6 522 465.5C523.2 466.1 524.3 466.6 525.5 467.3C528.2 466.3 528.2 465.7 527.4 462.8Z"/>' +
 '<path fill="#D23946" d="M429.7 563.1C456.5 566.3 477 573.1 502.7 580.6C518.7 585.3 534.6 589.5 550.7 594.3L543.1 600.2C533.3 607.6 525.9 611.7 515.4 617.7C511.1 619.3 506.3 622 501.5 623.1C501.2 623.2 500.9 623.3 500.7 623.5C498.9 623.8 497 624.1 495.3 624.5C473 625.4 461.6 612.8 443.8 601.6C427.7 591.5 414.1 587.5 395.3 587.6C406.6 578.8 417.9 571.3 429.7 563.1Z"/>' +
 '<path fill="#B53543" d="M436.9 557C460.6 557.2 477.6 566.8 500 572.6C522.6 578.5 541.8 581.2 565 582.4C560.1 586.6 555.8 590.5 550.7 594.3C534.6 589.5 518.7 585.3 502.7 580.6C477 573.1 456.5 566.3 429.7 563.1C431.9 561.2 434.7 558.7 436.9 557Z"/>' +
 '<defs><linearGradient id="pgs-pl-g0" gradientUnits="userSpaceOnUse" x1="542.6" y1="510.6" x2="448.1" y2="561.1"><stop offset="0" stop-color="#F7F6F5" stop-opacity="0.31"/><stop offset="1" stop-color="#F5F5F4" stop-opacity="0.66"/></linearGradient></defs>' +
 '<path fill="url(#pgs-pl-g0)" d="M510.9 479.7C513 481.2 513.3 481.1 515.8 481.7L516.5 481.8L516.4 482.8C521.2 488 520.7 485.7 526.5 488.8C527.4 489.3 530.5 494 531.9 495.4C530.1 494.9 530.6 495.1 529.2 493.8C525.6 490.6 524.5 490.4 520.3 490.3L519.8 489.3L519.5 489.2L519.3 490C520.3 491.5 520.5 492 521 493.8C524.8 498.6 527.4 498.7 532 502.4C534.9 504.8 541.5 512.1 543.7 515.4C544 515.8 543.9 518.6 543.9 519.3L544 519.9C546 520.6 547.6 520.8 548.8 522.2C550.7 530.4 551.6 557 549 565.4C546.2 567.7 543.3 569.9 546.6 575C546.7 575.1 546.8 575.2 546.9 575.3C545 574.6 527.9 572.4 524.3 571.8C526.8 570.4 531 570.3 532.1 569.2C531.9 569.1 531.7 569 531.5 569C530.6 569.1 529.8 568.5 529 568.5C527.8 568.5 526.1 568.1 525.1 569.1C524.7 569.6 524.4 569.5 523.8 569.3C522.7 569 522.8 568 522.5 567.3C522.3 566.9 521.2 567.1 520.8 567C520.2 566.8 520.7 565.6 520 565.7C519.5 566 519.8 566.4 519.1 566.9C517.8 565 515.3 567.4 513.5 565.5C512.9 564.8 507.3 567.1 506.5 565.7C506.9 565.2 508.7 565.3 508.6 564.7C507.1 564.1 506.7 563.9 505.3 563.2C503.6 562.3 505.1 561.3 503.9 561.1L503.8 561.3C503.7 561.9 503.9 561.7 503.5 562C502.5 561.8 501.7 560.6 500.5 561.1L500.5 561.2C501.9 563.3 505.8 563.3 505.5 567.6C494.1 565.8 476.7 557.8 464.2 554.7C464.3 547.1 460.4 549.8 456.1 549.2C456.1 549 456.2 548.8 456.2 548.5C455.8 548.1 453 548.2 452.5 548.5C450.8 549.6 451 547.3 450.3 546.6C449.8 546.6 449.7 546.7 449.3 546.9C448.8 546.6 448.4 546.3 447.9 546C447.7 545.3 447.6 544.8 446.7 544.6C444 543.9 444.9 541.5 444.2 539.7C443.9 538.8 441.3 542.7 441.2 542.7C440.3 543.7 440.2 543.7 440 544.9L440 545.5L439.5 545.5C439.5 545.3 439.6 544.1 439.6 543.9C443.7 520.3 447.9 500 467.7 484.8L467.8 485.6C467.9 486.6 467.4 487.2 468.2 488C469.2 488.8 471.1 489.2 472.1 488.2C472.8 487.3 471.5 484.7 473.3 484.8C473.6 484.8 474.2 486.2 474.3 486.5C475.4 488.8 477 486.7 478.7 487.7C479.1 488 480.4 487.1 481 487.8C481.6 488 484.1 487.5 484.9 487.9C483.9 488 483.5 487.7 482.6 488.2C482.8 488.7 483.4 488.6 483.8 488.9C485 489.6 485.8 489.8 487.1 490C488.7 490.6 488 488.5 489.7 489C490.2 489.2 490.9 488.8 491.2 488.6L491.2 488.5L491.1 488.5C491.6 488.2 493 488 493.2 487.7C493.2 487.5 493.2 487.5 493.1 487.4C493 487.2 492.8 487 492.7 486.9C492.7 486.8 492.7 486.8 492.7 486.8C493.7 486.7 494.8 486.5 495.8 486.2C499.5 486.5 500.9 485.5 504.1 487.9C505.9 483.9 497.1 484.8 494.4 484.7L494.5 483.8C498.8 482.8 500.9 482.3 505 484C504.9 484.2 504.9 484.4 504.8 484.7C506.9 483 505.6 484.1 506.8 484.2C507.3 483.9 507.9 482.4 508.5 482.5C508.6 482.6 508.6 482.6 508.6 482.6C509.9 481.8 510.3 481 510.9 479.7Z"/>' +
 '<path fill="#D23946" d="M534.4 469.1C539.4 469.8 544.4 470.8 549.3 472.1C571.3 478 586.1 489.9 597.9 509.8C609.6 529.8 607.4 550.4 603.4 572.4C603.2 573.6 601.9 573.7 600.9 574C589.4 576.9 573.2 577.4 561.4 576C564.4 540.7 570 512.1 545.9 482.9C543.9 480.4 535 471.4 534.4 469.1Z"/>' +
 '<path fill="#EEF5F6" fill-opacity="0.11" d="M516.5 481.8C525.9 482.9 537.9 494.8 543.7 501.9C546.2 504.9 547.8 508.3 550.8 510.8C551.3 514.1 551.7 517.4 552.4 520.7C555.9 535.7 554.4 552.8 553.5 568C553.4 569.6 550.4 573.6 550.1 575L548.8 574.9L548.3 574.3C555.2 566.8 551.8 533.6 551.3 522.9C551 516.3 537.9 497.4 531.9 495.4C530.5 494 527.4 489.3 526.5 488.8C520.7 485.7 521.2 488 516.4 482.8L516.5 481.8Z"/>' +
 '<path fill="#EEF5F6" fill-opacity="0.25" d="M521 493.8C520.5 492 520.3 491.5 519.3 490L519.5 489.2L519.8 489.3L520.3 490.3C524.5 490.4 525.6 490.6 529.2 493.8C530.6 495.1 530.1 494.9 531.9 495.4C537.9 497.4 551 516.3 551.3 522.9C551.8 533.6 555.2 566.8 548.3 574.3C548.8 570 551.4 567.6 551.3 564.8C551.2 556.7 551.7 527.3 549.6 521.1C548 519.8 545.9 519.5 543.9 519.3C543.9 518.6 544 515.8 543.7 515.4C541.5 512.1 534.9 504.8 532 502.4C527.4 498.7 524.8 498.6 521 493.8Z"/>' +
 '<path fill="#EEF5F6" fill-opacity="0.26" d="M491.7 480.4L491.6 481C491.2 484 489.7 484 494.5 483.8L494.4 484.7C494.1 484.8 494 484.8 493.9 485C493.9 485.6 495.5 486.1 495.8 486.2C494.8 486.5 493.7 486.7 492.7 486.8C492.7 486.8 492.7 486.8 492.7 486.9C492.8 487 493 487.2 493.1 487.4C493.2 487.5 493.2 487.5 493.2 487.7C493 488 491.6 488.2 491.1 488.5L491.2 488.5L491.2 488.6C490.9 488.8 490.2 489.2 489.7 489C488 488.5 488.7 490.6 487.1 490C485.8 489.8 485 489.6 483.8 488.9C483.4 488.6 482.8 488.7 482.6 488.2C483.5 487.7 483.9 488 484.9 487.9C484.1 487.5 481.6 488 481 487.8C480.4 487.1 479.1 488 478.7 487.7C477 486.7 475.4 488.8 474.3 486.5C474.2 486.2 473.6 484.8 473.3 484.8C471.5 484.7 472.8 487.3 472.1 488.2C471.1 489.2 469.2 488.8 468.2 488C467.4 487.2 467.9 486.6 467.8 485.6L467.7 484.8C469.3 483.9 471.8 481.8 473.3 481.3C475.3 481.3 478.8 481.3 480.7 481.2L481.1 482.1C482.5 484.8 484.8 482.1 487.3 482.2C488.7 482.3 490.6 481.4 491.7 480.4Z"/>' +
 '<path fill="#EEF5F6" fill-opacity="0.62" d="M438.3 550.9C438.6 549.4 438.9 547.3 439.5 545.8L440 546.8C440.5 548 440.2 549.2 440.7 550.3C440.8 550.6 443.6 550.6 444 550.2C444.7 547.6 445.6 547.3 447.9 546C448.4 546.3 448.8 546.6 449.3 546.9C449.7 546.7 449.8 546.6 450.3 546.6C451 547.3 450.8 549.6 452.5 548.5C453 548.2 455.8 548.1 456.2 548.5C456.2 548.8 456.1 549 456.1 549.2C460.4 549.8 464.3 547.1 464.2 554.7C456.4 552 446.6 551 438.3 550.9Z"/>' +
 '<path fill="#EEF5F6" fill-opacity="0.35" d="M505.5 567.6C505.8 563.3 501.9 563.3 500.5 561.2L500.5 561.1C501.7 560.6 502.5 561.8 503.5 562C503.9 561.7 503.7 561.9 503.8 561.3L503.9 561.1C505.1 561.3 503.6 562.3 505.3 563.2C506.7 563.9 507.1 564.1 508.6 564.7C508.7 565.3 506.9 565.2 506.5 565.7C507.3 567.1 512.9 564.8 513.5 565.5C515.3 567.4 517.8 565 519.1 566.9C519.8 566.4 519.5 566 520 565.7C520.7 565.6 520.2 566.8 520.8 567C521.2 567.1 522.3 566.9 522.5 567.3C522.8 568 522.7 569 523.8 569.3C524.4 569.5 524.7 569.6 525.1 569.1C526.1 568.1 527.8 568.5 529 568.5C529.8 568.5 530.6 569.1 531.5 569C531.7 569 531.9 569.1 532.1 569.2C531 570.3 526.8 570.4 524.3 571.8C518.4 570.3 511.4 568.7 505.5 567.6Z"/>' +
 '<path fill="#EEF5F6" fill-opacity="0.29" d="M543.9 519.3C545.9 519.5 548 519.8 549.6 521.1C551.7 527.3 551.2 556.7 551.3 564.8C551.4 567.6 548.8 570 548.3 574.3L548.8 574.9L546.9 575.3C546.8 575.2 546.7 575.1 546.6 575C543.3 569.9 546.2 567.7 549 565.4C551.6 557 550.7 530.4 548.8 522.2C547.6 520.8 546 520.6 544 519.9L543.9 519.3Z"/>' +
 '<path fill="#B53543" fill-opacity="0.89" d="M413.3 597.4C409.8 597.5 406.2 598.2 402.5 598C401.1 597.8 388.5 598.6 388.6 596.3C388.9 592.8 410.4 594.7 413 595.3L413.3 597.4Z"/>' +
 '<path fill="#EEF5F6" fill-opacity="0.13" d="M480.7 481.2C484.2 480.8 489.3 481.2 491.1 477.7C492.5 475.1 495.4 476.6 497.5 476.7C500.3 477 501.2 477.7 504.2 476.8L504.4 477C504.9 478.6 509 477 510.2 479.2C510.3 479.3 510.7 479.6 510.9 479.7C510.3 481 509.9 481.8 508.6 482.6C508.6 482.6 508.6 482.6 508.5 482.5C507.9 482.4 507.3 483.9 506.8 484.2C505.6 484.1 506.9 483 504.8 484.7C504.9 484.4 504.9 484.2 505 484C503.9 480.2 505.6 478.4 502.5 478.2C496.9 477.9 496.3 477.5 491.7 480.4C490.6 481.4 488.7 482.3 487.3 482.2C484.8 482.1 482.5 484.8 481.1 482.1L480.7 481.2Z"/>' +
 '<defs><linearGradient id="pgs-pl-g1" gradientUnits="userSpaceOnUse" x1="499.5" y1="478.5" x2="498.6" y2="482.2"><stop offset="0" stop-color="#F9F8F7" stop-opacity="0.14"/><stop offset="1" stop-color="#F8F8F7" stop-opacity="0.20"/></linearGradient></defs>' +
 '<path fill="url(#pgs-pl-g1)" d="M491.7 480.4C496.3 477.5 496.9 477.9 502.5 478.2C505.6 478.4 503.9 480.2 505 484C500.9 482.3 498.8 482.8 494.5 483.8C489.7 484 491.2 484 491.6 481L491.7 480.4Z"/>' +
 '<path fill="#EEF5F6" fill-opacity="0.37" d="M440 544.9C440.2 543.7 440.3 543.7 441.2 542.7C441.3 542.7 443.9 538.8 444.2 539.7C444.9 541.5 444 543.9 446.7 544.6C447.6 544.8 447.7 545.3 447.9 546C445.6 547.3 444.7 547.6 444 550.2C443.6 550.6 440.8 550.6 440.7 550.3C440.2 549.2 440.5 548 440 546.8L439.5 545.8L439.5 545.5L440 545.5C440.7 546.4 440.7 546.4 441.3 547.5C442.2 547.7 444.5 544.5 440 544.9Z"/>' +
 '<path fill="#EEF5F6" fill-opacity="0.18" d="M517.4 463C518.5 461.1 519.2 461.9 520.3 462.7C521.1 463.2 523.6 460.4 527.4 462.8L526.8 462.9C523.3 463.2 524.2 462.5 522 465.5C521.3 465.6 520.5 465.8 519.7 465.9C515.1 466.7 513.8 466.2 517.4 463Z"/>' +
 '<path fill="#EEF5F6" d="M525.5 467.3C522.8 468.8 515.9 468.6 514.1 465.9C513.9 465.6 513.8 465.2 513.9 464.8C514.3 463.3 515.9 462.4 517.4 463C513.8 466.2 515.1 466.7 519.7 465.9C520.5 465.8 521.3 465.6 522 465.5C523.2 466.1 524.3 466.6 525.5 467.3Z"/>' +
 '<path fill="#EEF5F6" fill-opacity="0.28" d="M494.4 484.7C497.1 484.8 505.9 483.9 504.1 487.9C500.9 485.5 499.5 486.5 495.8 486.2C495.5 486.1 493.9 485.6 493.9 485C494 484.8 494.1 484.8 494.4 484.7Z"/>' +
 '<path fill="#EEF5F6" fill-opacity="0.33" d="M440 544.9C444.5 544.5 442.2 547.7 441.3 547.5C440.7 546.4 440.7 546.4 440 545.5L440 544.9Z"/>' +
 '<path fill="#D23946" fill-opacity="0.97" d="M413 595.3C416.8 596.2 418.5 596.6 413.3 597.4L413 595.3Z"/>' +
 '<path fill="#3E3F48" fill-opacity="0.91" d="M543.1 600.2C545.4 599.7 545.3 599 545.8 600.8C545.9 600.8 546 600.7 546.2 600.7C546.2 600.6 546.3 600.6 546.4 600.6C547.2 603.4 543.8 602.2 544.2 607.5C538.6 612.4 525 620.3 518.1 623.3C515.6 619 522.8 620.3 520.3 617.6C520 616.7 516.2 617.6 515.4 617.7C525.9 611.7 533.3 607.6 543.1 600.2Z"/>' +
 '<path fill="#3E3F48" fill-opacity="0.80" d="M515.4 617.7C516.2 617.6 520 616.7 520.3 617.6C522.8 620.3 515.6 619 518.1 623.3C514.1 625.5 508.4 627.6 504 628.8C502.5 626.2 498.6 626.9 498.6 625.9C500 624.6 499.7 625.4 500.7 623.5C500.9 623.3 501.2 623.2 501.5 623.1C506.3 622 511.1 619.3 515.4 617.7Z"/>' +
 '<path fill="#3E3F48" fill-opacity="0.82" d="M495.3 624.5C497 624.1 498.9 623.8 500.7 623.5C499.7 625.4 500 624.6 498.6 625.9C498.6 626.9 502.5 626.2 504 628.8C496.5 631.2 490.8 631.4 483.1 630.3C483.6 630.2 485.4 630.1 485.4 629.3C485 628.8 484.2 628.6 483.7 628.1C483.6 627.2 494 624.9 495.3 624.5Z"/>' +
 '</svg>';

var playerIcon = L.divIcon({
  className: 'player-marker',
  html: PLAYER_SVG,
  iconSize: [40, 25],
  iconAnchor: [20, 16]
});

/* Rough metres between two points: enough to tell a walk step from a jump and
 * to decide arrival. */
function metresBetween(aLat, aLng, bLat, bLng) {
  var k = 111320, dy = (aLat - bLat) * k;
  var dx = (aLng - bLng) * k * Math.cos((aLat + bLat) * Math.PI / 360);
  return Math.sqrt(dx * dx + dy * dy);
}

/* The cap glides between fixes instead of stepping once per poll: a walk at
 * 6 m/s otherwise sits still for a whole poll, then hops, which reads as a
 * map that ignored the tap. Jumps (teleports, first fix) snap. */
var GLIDE_MAX_M = 500;
var posAnim = null;          // requestAnimationFrame id of the running glide
var teleportHold = null;     // { lat, lng, until }: optimistic jump awaiting the pusher

function glideTo(lat, lng, ms) {
  if (posAnim && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(posAnim);
  posAnim = null;
  var from = posMarker.getLatLng && posMarker.getLatLng();
  if (!from || typeof requestAnimationFrame !== 'function' ||
      metresBetween(from.lat, from.lng, lat, lng) > GLIDE_MAX_M) {
    posMarker.setLatLng([lat, lng]);
    return;
  }
  var t0 = null;
  function step(ts) {
    if (t0 === null) t0 = ts;
    var f = Math.min(1, (ts - t0) / ms);
    var cur = [from.lat + (lat - from.lat) * f, from.lng + (lng - from.lng) * f];
    posMarker.setLatLng(cur);
    if (walkTrack) walkTrack.line.setLatLngs([cur, [walkTrack.lat, walkTrack.lng]]);
    posAnim = f < 1 ? requestAnimationFrame(step) : null;
  }
  posAnim = requestAnimationFrame(step);
}

/* snap: draw exactly here now (optimistic teleport). Otherwise pos is a polled
 * fix; while a map teleport is still landing, a fix far from its target is the
 * pre-jump position and would drag the cap back, so it is skipped. */
function drawPos(pos, snap) {
  if (!pos.valid) return;
  if (snap === true) {
    teleportHold = { lat: pos.lat, lng: pos.lng, until: Date.now() + 8000 };
  } else if (teleportHold) {
    if (Date.now() > teleportHold.until ||
        metresBetween(pos.lat, pos.lng, teleportHold.lat, teleportHold.lng) < 50) {
      teleportHold = null;
    } else {
      return;
    }
  }
  playerPos = pos;
  var ll = [pos.lat, pos.lng];
  if (!posMarker) {
    posMarker = L.marker(ll, {
      icon: playerIcon, interactive: false, keyboard: false, zIndexOffset: 1000
    }).addTo(map);
  } else if (snap === true) {
    if (posAnim && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(posAnim);
    posAnim = null;
    posMarker.setLatLng(ll);
  } else {
    glideTo(pos.lat, pos.lng, walkTrack ? WALK_POLL_MS : REFRESH_MS);
  }
  updateWalkTrack(pos);
}

/* ---- map Walk feedback -----------------------------------------------------
   After Walk the page polls position faster and draws a dashed line from the
   cap to the destination, so the walk is visible from the first second. Ends
   on arrival, on a new Walk/Teleport, or after WALK_TRACK_MAX_MS. */
var WALK_POLL_MS = 700;
var WALK_ARRIVE_M = 4;
var WALK_TRACK_MAX_MS = 30 * 60 * 1000;
var walkTrack = null;        // { lat, lng, line, dot, timer, until }

function startWalkTrack(lat, lng) {
  stopWalkTrack();
  var from = playerPos && playerPos.valid ? [playerPos.lat, playerPos.lng] : [lat, lng];
  walkTrack = {
    lat: lat, lng: lng, until: Date.now() + WALK_TRACK_MAX_MS,
    line: L.polyline([from, [lat, lng]], {
      color: '#06E2F2', weight: 3, opacity: 0.85, dashArray: '6 8', interactive: false
    }).addTo(map),
    dot: L.circleMarker([lat, lng], {
      radius: 6, color: '#06E2F2', weight: 2, fillColor: '#ffffff', fillOpacity: 0.9,
      interactive: false
    }).addTo(map),
    timer: setInterval(function () { refresh(true); }, WALK_POLL_MS)
  };
  if (playerPos && playerPos.valid) {
    var m = metresBetween(playerPos.lat, playerPos.lng, lat, lng);
    toast('walking ' + (m < 1000 ? Math.round(m) + ' m' : (m / 1000).toFixed(1) + ' km'), 1600);
  } else {
    toast('walking', 1600);
  }
}

function stopWalkTrack() {
  if (!walkTrack) return;
  if (walkTrack.timer) clearInterval(walkTrack.timer);
  if (walkTrack.line) map.removeLayer(walkTrack.line);
  if (walkTrack.dot) map.removeLayer(walkTrack.dot);
  walkTrack = null;
}

function updateWalkTrack(pos) {
  if (!walkTrack) return;
  if (Date.now() > walkTrack.until ||
      metresBetween(pos.lat, pos.lng, walkTrack.lat, walkTrack.lng) <= WALK_ARRIVE_M) {
    stopWalkTrack();
    return;
  }
  // While the cap glides, the glide moves the line's start with it.
  if (!posAnim) walkTrack.line.setLatLngs([[pos.lat, pos.lng], [walkTrack.lat, walkTrack.lng]]);
}

/* ---- active route overlay --------------------------------------------------
   getStateJson carries "route" only while the Auto Walk page's Show Route on
   Map switch is on and a GPX / in-game Route is actually being walked (long
   routes arrive as a nearby window around the current point). It is a read-only
   guide: never pan/zoom for it, never intercept taps, and drop it at once when
   the walk stops or the switch goes off. */
var ROUTE_SVG =
  '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">' +
  '<circle cx="10" cy="10" r="8" fill="#0f172a" fill-opacity="0.85" stroke="#38bdf8" stroke-width="2"/>' +
  '<circle cx="10" cy="10" r="3" fill="#38bdf8"/></svg>';
var routeIcon = L.divIcon({
  className: 'pgs-route-tip', html: ROUTE_SVG,
  iconSize: [20, 20], iconAnchor: [10, 10]
});

function clearRoute() {
  if (routeLine) { map.removeLayer(routeLine); routeLine = null; }
  if (routeTip) { map.removeLayer(routeTip); routeTip = null; }
}

function drawRoute(r) {
  var src = (r && r.pts) ? r.pts : null;
  if (!src || src.length < 2) { clearRoute(); return; }
  var ll = [];
  for (var i = 0; i < src.length; i++) {
    var p = src[i];
    if (!p || !isFinite(p[0]) || !isFinite(p[1])) continue;
    ll.push([p[0], p[1]]);
  }
  if (ll.length < 2) { clearRoute(); return; }
  if (routeLine) {
    routeLine.setLatLngs(ll);
  } else {
    routeLine = L.polyline(ll, {
      color: '#38bdf8', weight: 4, opacity: 0.9, dashArray: '7 6',
      interactive: false
    }).addTo(map);
  }
  // "at" and "first" are 1-based indices in the full route; the page only
  // holds the nearby window, so subtract the window's start.
  var at = (r.at > 0 ? r.at : 1) - (r.first > 0 ? r.first : 1);
  if (at < 0) at = 0;
  if (at >= ll.length) at = ll.length - 1;
  if (routeTip) routeTip.setLatLng(ll[at]);
  else routeTip = L.marker(ll[at], {
    icon: routeIcon, interactive: false, keyboard: false, zIndexOffset: 900
  }).addTo(map);
}

function favId(f) { return f.lat.toFixed(6) + ',' + f.lng.toFixed(6); }

function drawFavs(favs) {
  favByIdx = favs;
  var seen = {};
  favs.forEach(function (f, i) {
    var id = favId(f);
    seen[id] = true;
    if (favMarkers[id]) { favMarkers[id].setLatLng([f.lat, f.lng]); return; }
    favMarkers[id] = L.circleMarker([f.lat, f.lng], {
      radius: 6, color: '#ffd740', weight: 2, fillColor: '#ffd740', fillOpacity: 0.85
    }).addTo(map).on('click', function (e) {
      if (L.DomEvent && L.DomEvent.stopPropagation) L.DomEvent.stopPropagation(e);
      showFavPopup(i);
    });
  });
  Object.keys(favMarkers).forEach(function (id) {
    if (!seen[id]) { map.removeLayer(favMarkers[id]); delete favMarkers[id]; }
  });
}

function showFavPopup(i) {
  dismissKeyboard();
  var f = favByIdx[i];
  if (!f) return;
  // Share the selected marker, card, saved toggle and two-tap teleport with
  // a regular map tap. setPin escapes the saved name before rendering it.
  setPin(f.lat, f.lng, f.label || 'Favourite');
}

/* ---- landmark layers (stops, gyms, raids, Power Spots) ----------------------
 *
 * The game thread snapshots the POI cache + radar into a versioned buffer
 * (mapui_poi.c); this page polls getPoisJson(sinceGen, mask) every REFRESH_MS while
 * open and reconciles one L.layerGroup per type. Markers are kept by id, so
 * a refresh only adds, removes or restyles what differs — an unchanged
 * version skips the redraw entirely. No wild Pokemon, by design.
 *
 * Row: [kind,lat,lng,team,tier,dex,"name",state,start,end,"id",battle,players,
 * defenders,defender_cp]. players = lobby size of a hatched raid / live Max
 * Battle, -1 unknown; defenders = gym defender count (0..6), defender_cp =
 * gym total defender CP. Both -1 when unknown and absent on an older payload.
 * kind 0 stop / 1 gym / 2 raid / 3 power; team 0 neutral 1 blue 2 red
 * 3 yellow (-1 unknown); state 0 egg / 1 hatched; start/end are native
 * epoch ms. Stop rows carry a Rocket invasion the same way: tier = class
 * (1 grunt, 2 leader, 3 Giovanni; -1 = none), dex = the InvasionCharacter
 * (41 Cliff, 42 Arlo, 43 Sierra, 44 Giovanni; 0 unknown), end = invasion
 * expiry. Times are native
 * epoch ms. Raid countdowns tick off the native clock (r.now at receive).
 * Power rows carry the Max Battle boss like raid rows do: tier = Max level
 * (1..5, 6 Dough, 8 Special), dex/name = boss (0/"" = no battle scheduled),
 * start/end = battle window (end falls back to the station schedule end). */

var LAYER_STOP = 1, LAYER_GYM = 2, LAYER_RAID = 4, LAYER_POWER = 8;

var poiMask = LAYER_STOP | LAYER_GYM | LAYER_RAID | LAYER_POWER;
var poiMaskAdopted = false;   // state.layers applied on first refresh
var poiGen = -1;              // last snapshot version (-1 = none yet)
var poiNow = 0;               // native epoch ms at the last snapshot
var poiNowLocal = 0;          // Date.now() when poiNow was received
var poiTimer = null;

var canvasR = (L.canvas ? L.canvas() : null);
function mkGroup() {
  if (L.layerGroup) return L.layerGroup();
  return { addTo: function () { return this; },
           addLayer: function () {}, removeLayer: function () {} };
}
var stopLayer = mkGroup(), gymLayer = mkGroup();
var raidLayer = mkGroup(), powerLayer = mkGroup();
var poiMarkers = { stop: {}, gym: {}, raid: {}, power: {} };

var TEAM_NAMES = ['Neutral', 'Mystic', 'Valor', 'Instinct'];
var TEAM_COLORS = { '-1': '#94a3b8', 0: '#94a3b8', 1: '#3b82f6', 2: '#ef4444', 3: '#eab308' };

function teamName(t) { return (t >= 0 && t <= 3) ? TEAM_NAMES[t] : ''; }
function teamColor(t) { return TEAM_COLORS[String(t)] || '#94a3b8'; }

/* ms of native clock left until endMs, using the native clock as anchor so
 * the page never depends on the phone's own clock being right. */
function poiRemaining(endMs) {
  if (!(endMs > 0) || !poiNow) return -1;
  return endMs - (poiNow + (Date.now() - poiNowLocal));
}

function fmtRemain(ms) {
  if (!(ms > 0)) return 'ended';
  var s = Math.floor(ms / 1000);
  var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  if (h) return h + ':' + (m < 10 ? '0' : '') + m + ':' + (r < 10 ? '0' : '') + r;
  return m + ':' + (r < 10 ? '0' : '') + r;
}

/* An egg counts down to its hatch moment when the radar gave one and it is
 * still ahead. An unknown (0) or already-passed start falls back to the end
 * time, so old payloads and stale rows keep counting down as before. */
function eggHatchMs(state, startMs) {
  return (state === 0 && startMs > 0 && poiRemaining(startMs) > 0) ? startMs : 0;
}

function fmtClock(endMs) {
  var d = new Date(endMs);
  var h = d.getHours(), m = d.getMinutes();
  return h + ':' + (m < 10 ? '0' : '') + m;
}

var ROCKET_LEADERS = { 41: 'Cliff', 42: 'Arlo', 43: 'Sierra' };
function rocketName(tier, character) {
  if (tier === 3) return 'Giovanni';
  if (tier === 2) return ROCKET_LEADERS[character] || 'Leader';
  return 'Grunt';
}

/* Lobby size, when one is known (players >= 0). */
function hasLobby(players) { return typeof players === 'number' && players >= 0; }
function lobbyText(players) { return players + ' in lobby'; }

/* Gym defenders (0..6) and total CP, when the radar knows them. */
function hasDefenders(n) { return typeof n === 'number' && n >= 0 && n <= 6; }
function defHtml(defenders) {
  return hasDefenders(defenders) ? '<div class="def-n">' + defenders + '/6</div>' : '';
}
function fmtCp(cp) { return String(cp).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
function defText(defenders, defender_cp) {
  var s = '';
  if (hasDefenders(defenders)) s += ' \u2022 ' + defenders + '/6 defenders';
  if (typeof defender_cp === 'number' && defender_cp >= 0)
    s += ' \u2022 ' + fmtCp(defender_cp) + ' CP';
  return s;
}

function poiLabel(kind, team, tier, name, state, endMs, battle, dex, players, startMs,
                  defenders, defender_cp) {
  var lob = hasLobby(players) ? ' • ' + lobbyText(players) : '';
  if (kind === 0) {
    if (!(tier >= 1)) return 'Stop';
    return 'Rocket Stop • ' + rocketName(tier, dex) +
           (endMs > 0 ? ' • ends ' + fmtClock(endMs) : '');
  }
  if (kind === 3) {
    if (dexLabel(tier, name)) {
      return 'Power Spot \u2022 ' + dexLabel(tier, name) + lob +
             (endMs > 0 ? ' \u2022 ends ' + fmtClock(endMs) : '');
    }
    return 'Power Spot';
  }
  if (kind === 2) {
    var head = (state === 0 ? '\uD83E\uDD5A T' + tier + ' Egg' : 'T' + tier + ' ' + (name || 'Raid'));
    var hatch = eggHatchMs(state, startMs);
    var hatches = hatch ? ' \u2022 hatches ' + fmtClock(hatch) : '';
    return head + hatches + defText(defenders, defender_cp) +
           (state === 0 ? '' : lob) + ' \u2022 ends ' + fmtClock(endMs);
  }
  var g = 'Gym' + (teamName(team) ? ' \u2022 ' + teamName(team) : '') +
          defText(defenders, defender_cp);
  return battle ? g + ' \u2022 in battle' : g;
}

/* Max Battle boss, like the raid badge but with the species sprite. The level
 * names mirror the game's pips: 1..5 Max tiers, 6 Dough, 8 Special. */
function maxLevelName(tier) {
  if (tier >= 1 && tier <= 5) return 'Max ' + tier;
  if (tier === 6) return 'Dough';
  if (tier === 8) return 'Special';
  return '';
}

function dexLabel(tier, name) {
  var lvl = maxLevelName(tier);
  if (!lvl && !name) return '';
  return (lvl ? lvl + ' ' : '') + (name || '?');
}

/* Species art over the bridge, cached per dex. Empty when this build has no
 * sprite baked or the bridge is not registered yet -- the badge then shows
 * text only. */
var spriteCache = {};
function spriteFor(dex) {
  if (!(dex > 0)) return '';
  var s = spriteCache[dex];
  if (s !== undefined) return s;
  s = '';
  try {
    if (window.PGS && PGS.getSpritePng) {
      var r = PGS.getSpritePng(dex);
      if (typeof r === 'string' && r.indexOf('data:image/png;base64,') === 0) s = r;
    }
  } catch (e) {}
  spriteCache[dex] = s;
  return s;
}

/* Raid / Max Battle marker: the landmark art (gym for a hatched raid, egg,
 * Power Spot beam) with a tiny boss sprite above it. Eggs and a build with no
 * sprite baked show a small tier tag in the sprite's place. Everything else
 * (species, tier, time left, lobby) lives in the tap dialog, so the map stays
 * uncluttered. The marker is anchored on the art, not on the sprite. */
var BOSS_W = 44, BOSS_H = 58, BOSS_ANCHOR_Y = 41;
function bossTag(kind, tier, state) {
  if (kind === 3) {
    if (tier >= 1 && tier <= 5) return 'M' + tier;
    return tier === 6 ? 'D' : (tier === 8 ? 'SP' : 'M');
  }
  return 'T' + tier;
}
function bossMarkerHtml(kind, art, tier, state, dex, extra) {
  var spr = (kind === 2 && state === 0) ? '' : spriteFor(dex);
  var top = spr
    ? '<img class="boss-mini" src="' + spr + '" alt="">'
    : '<span class="boss-tag' + (kind === 2 && state === 0 ? ' boss-tag-egg' : '') + '">' +
      bossTag(kind, tier, state) + '</span>';
  return '<div class="poi-boss">' +
         '<div class="boss-top">' + top + '</div>' +
         '<div class="poi-boss-art">' + art + '</div>' +
         (extra || '') + '</div>';
}

/* Dialog header for a raid / Max Battle: what setPin() renders above the
 * coordinates. Null for plain landmarks (stops, gyms, idle Power Spots). */
function poiInfo(f) {
  var raid = f.kind === 2, power = f.kind === 3 && (f.dex > 0 || f.tier > 0);
  if (!raid && !power) return null;
  var title, sub;
  if (power) {
    var lvl = (f.tier >= 1 && f.tier <= 5) ? 'Tier ' + f.tier : maxLevelName(f.tier);
    title = f.name || 'Unknown boss';
    sub = 'Max Battle' + (lvl ? ' • ' + lvl : '');
  } else if (f.state === 0) {
    title = 'Tier ' + f.tier + ' Egg';
    sub = 'Raid egg • boss not revealed yet';
  } else {
    title = f.name || 'Unknown boss';
    sub = 'Tier ' + f.tier + ' Raid';
  }
  return { title: title, sub: sub, kind: f.kind, state: f.state,
           sprite: (raid && f.state === 0) ? '' : spriteFor(f.dex),
           startMs: raid ? f.startMs : 0, endMs: f.endMs,
           players: (raid && f.state === 0) ? -1 : f.players };
}

/* The place line under the boss block: what the raid / battle sits on. */
function poiPlaceLabel(f) {
  if (f.kind === 3) return 'Power Spot';
  return 'Gym' + (teamName(f.team) ? ' • ' + teamName(f.team) : '') +
         defText(f.defenders, f.defender_cp);
}

/* POI icon set (operator-supplied SVG art, one gradient defs block in
 * map.html so the ids stay unique document-wide). viewBox 200x200, drawn
 * with width/height 100% so chips (20px) and markers (26-38px) share them.
 * Gym keeps its team signal as a CSS ring (var --team); raids keep the
 * tier/countdown badge under the art; hatched raids read as the gym they
 * sit on, eggs read as eggs. */
var POI_SVG_GYM =
 '<svg viewBox="0 0 200 200" width="100%" height="100%">' +
 '<g transform="translate(100,108)">' +
 '<polygon points="0,65 -40,-45 40,-45" fill="url(#pgsGradGym)" opacity="0.7"/>' +
 '<polygon points="0,65 -25,-45 25,-45" fill="#FFFFFF" opacity="0.4"/>' +
 '<line x1="0" y1="-45" x2="0" y2="68" stroke="#FFFFFF" stroke-width="3"/>' +
 '<ellipse cx="0" cy="68" rx="14" ry="4" fill="#FFCC00"/>' +
 '<polygon points="-45,-30 -33,-40 -33,-5 -45,-15" fill="#DDDDDD" opacity="0.9"/>' +
 '<polygon points="45,-30 33,-40 33,-5 45,-15" fill="#DDDDDD" opacity="0.9"/>' +
 '<polygon points="-25,-10 -15,-20 -15,15 -25,5" fill="#FFFFFF"/>' +
 '<polygon points="25,-10 15,-20 15,15 25,5" fill="#FFFFFF"/>' +
 '<ellipse cx="0" cy="-65" rx="90" ry="28" fill="#C8B8DB" stroke="#8A7A9E" stroke-width="2"/>' +
 '<ellipse cx="0" cy="-67" rx="78" ry="22" fill="#5A4A6E"/>' +
 '<ellipse cx="0" cy="-63" rx="72" ry="18" fill="#48A856"/>' +
 '<line x1="-72" y1="-63" x2="72" y2="-63" stroke="#FFFFFF" stroke-width="2" opacity="0.6"/>' +
 '<ellipse cx="0" cy="-63" rx="18" ry="6" stroke="#FFFFFF" stroke-width="2" fill="none" opacity="0.6"/>' +
 '</g></svg>';

var POI_SVG_RAID =
 '<svg viewBox="0 0 200 200" width="100%" height="100%">' +
 '<g transform="translate(100,108)">' +
 '<path d="M0,-80 C40,-80 58,-20 58,22 C58,55 35,72 0,72 C-35,72 -58,55 -58,22 C-58,-20 -40,-80 0,-80 Z" fill="url(#pgsGradEgg)"/>' +
 '<path d="M-54,8 C-26,22 26,-5 55,10 C56,15 56,20 55,25 C26,10 -26,35 -54,22 C-55,18 -55,13 -54,8 Z" fill="#FFAABB" opacity="0.85"/>' +
 '<path d="M-46,-32 C-18,-18 18,-40 47,-27 C50,-18 52,-9 53,0 C22,-13 -22,9 -51,-4 C-50,-14 -48,-23 -46,-32 Z" fill="#FFAABB" opacity="0.85"/>' +
 '<ellipse cx="-13" cy="37" rx="16" ry="7" fill="#FFAABB" opacity="0.8" transform="rotate(-10, -13, 37)"/>' +
 '<path d="M-13,-65 C4,-65 30,-20 30,15" stroke="#FFFFFF" stroke-width="4" fill="none" stroke-linecap="round" opacity="0.3"/>' +
 '</g></svg>';

var POI_SVG_STOP =
 '<svg viewBox="0 0 200 200" width="100%" height="100%">' +
 '<g transform="translate(100,108)">' +
 '<line x1="0" y1="35" x2="0" y2="75" stroke="#00D5FF" stroke-width="4"/>' +
 '<ellipse cx="0" cy="75" rx="14" ry="4" fill="#00D5FF"/>' +
 '<ellipse cx="0" cy="55" rx="24" ry="5" fill="#00D5FF" opacity="0.7"/>' +
 '<circle cx="0" cy="-10" r="65" stroke="#00D5FF" stroke-width="7" fill="none" opacity="0.9"/>' +
 '<circle cx="0" cy="-10" r="45" stroke="#00D5FF" stroke-width="11" fill="none"/>' +
 '<circle cx="0" cy="-10" r="20" fill="#00D5FF"/>' +
 '<circle cx="0" cy="-10" r="75" stroke="#00D5FF" stroke-width="2.5" stroke-dasharray="35 18" fill="none"/>' +
 '</g></svg>';

/* Rocket-invaded stop: the stop's rings in Rocket red over a dark disc with
 * an R, gold for a Leader / Giovanni. Only ever drawn as an <img> (below). */
function rocketSvg(ring) {
  return '<svg viewBox="0 0 200 200" width="100%" height="100%">' +
   '<g transform="translate(100,108)">' +
   '<line x1="0" y1="35" x2="0" y2="75" stroke="' + ring + '" stroke-width="4"/>' +
   '<ellipse cx="0" cy="75" rx="14" ry="4" fill="' + ring + '"/>' +
   '<circle cx="0" cy="-10" r="75" stroke="' + ring + '" stroke-width="2.5" stroke-dasharray="35 18" fill="none"/>' +
   '<circle cx="0" cy="-10" r="62" fill="#17171c" stroke="' + ring + '" stroke-width="9"/>' +
   '<path fill="#ffffff" fill-rule="evenodd" d="M-20,-39 L2,-39 A16,16 0 0 1 2,-7 L1,-7 L18,19 L4,19 L-8,-3 L-8,19 L-20,19 Z M-8,-29 L1,-29 A6,6 0 0 1 1,-17 L-8,-17 Z"/>' +
   '</g></svg>';
}
var POI_SVG_ROCKET = rocketSvg('#e3262e');
var POI_SVG_ROCKET_BOSS = rocketSvg('#f5b400');

var POI_SVG_POWER =
 '<svg viewBox="0 0 200 200" width="100%" height="100%">' +
 '<g transform="translate(100,108)">' +
 '<polygon points="0,75 -55,-50 55,-50" fill="url(#pgsGradPower)" opacity="0.85"/>' +
 '<polygon points="0,75 -22,-50 22,-50" fill="#FFFFFF" opacity="0.6"/>' +
 '<line x1="0" y1="-60" x2="0" y2="78" stroke="#FFFFFF" stroke-width="3.5"/>' +
 '<ellipse cx="0" cy="78" rx="16" ry="5" fill="#FF00CC"/>' +
 '<ellipse cx="0" cy="78" rx="9" ry="3" fill="#FFFFFF"/>' +
 '<polygon points="-55,-40 -42,-53 -42,-10 -55,-23" fill="#E2B2FF" opacity="0.9"/>' +
 '<polygon points="55,-40 42,-53 42,-10 55,-23" fill="#E2B2FF" opacity="0.9"/>' +
 '<polygon points="-30,-15 -20,-28 -20,12 -30,0" fill="#FFFFFF"/>' +
 '<polygon points="30,-15 20,-28 20,12 30,0" fill="#FFFFFF"/>' +
 '<ellipse cx="0" cy="-58" rx="85" ry="26" fill="#8A2BE2" stroke="#D8BFD8" stroke-width="2.5"/>' +
 '<ellipse cx="0" cy="-60" rx="73" ry="21" fill="#4A0072"/>' +
 '<ellipse cx="0" cy="-57" rx="68" ry="17" fill="#2A0044"/>' +
 '<g transform="translate(0, -90) scale(0.65)">' +
 '<circle cx="0" cy="0" r="24" fill="#FF0077" opacity="0.85"/>' +
 '<circle cx="0" cy="0" r="16" fill="#111111"/>' +
 '<circle cx="0" cy="0" r="6" fill="#FFFFFF"/>' +
 '</g>' +
 '</g></svg>';

/* Stops are the bulk of the map (up to ~300 rows), so they are drawn as one
 * shared <img> icon each, not inline SVG: an inline <svg> is a live DOM
 * subtree per marker that the WebView re-lays-out and re-paints on every
 * pan and zoom frame, which is what made a stop-heavy map stutter. The
 * image is rasterised once and every stop reuses the same L.icon. */
function svgDataUrl(svg) {
  return 'data:image/svg+xml;charset=utf-8,' +
         encodeURIComponent(svg.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" '));
}
function mkImgIcon(svg, cls, size) {
  var opts = { iconUrl: svgDataUrl(svg), className: 'poi-marker ' + cls,
               iconSize: [size, size], iconAnchor: [size / 2, size / 2] };
  return L.icon ? L.icon(opts) : L.divIcon({ className: opts.className, html: svg,
                                             iconSize: opts.iconSize, iconAnchor: opts.iconAnchor });
}
var stopIcons = null;   // built on first use (L.icon exists by then)
function stopIcon(tier) {
  if (!stopIcons) {
    stopIcons = {
      plain:  mkImgIcon(POI_SVG_STOP, 'poi-stop', 26),
      rocket: mkImgIcon(POI_SVG_ROCKET, 'poi-stop poi-rocket', 30),
      boss:   mkImgIcon(POI_SVG_ROCKET_BOSS, 'poi-stop poi-rocket', 30)
    };
  }
  if (!(tier >= 1)) return stopIcons.plain;
  return (tier === 2 || tier === 3) ? stopIcons.boss : stopIcons.rocket;
}

function makePoiMarker(kind, lat, lng, team, tier, name, state, endMs, dex, players, startMs,
                       defenders, defender_cp) {
  var m;
  if (kind === 0) {
    m = L.marker([lat, lng], {
      icon: stopIcon(tier),
      keyboard: false,
      // invaded stops sit above plain ones where they overlap
      zIndexOffset: tier >= 1 ? 200 : 0
    });
  } else if (kind === 1) {
    m = L.marker([lat, lng], {
      icon: L.divIcon({ className: 'poi-marker poi-gym',
                         html: '<div class="poi-gym-ring" style="--team:' +
                               teamColor(team) + '">' + POI_SVG_GYM + '</div>' +
                               defHtml(defenders),

                        iconSize: [38, 38], iconAnchor: [19, 19] }),
      keyboard: false
    });
  } else if (kind === 2) {
    // Hatched raid: the gym it sits on with the boss above; egg: egg + tier.
    var art = (state === 0) ? POI_SVG_RAID : POI_SVG_GYM;
    m = L.marker([lat, lng], {
      icon: L.divIcon({ className: 'poi-marker poi-raid',
                        html: bossMarkerHtml(2, art, tier, state, dex, defHtml(defenders)),
                        iconSize: [BOSS_W, BOSS_H], iconAnchor: [BOSS_W / 2, BOSS_ANCHOR_Y] }),
      keyboard: false
    });
  } else if (dex > 0 || tier > 0) {
    // Power Spot with a Max Battle: the beam with the boss above it.
    m = L.marker([lat, lng], {
      icon: L.divIcon({ className: 'poi-marker poi-power poi-power-boss',
                        html: bossMarkerHtml(3, POI_SVG_POWER, tier, 0, dex, ''),
                        iconSize: [BOSS_W, BOSS_H], iconAnchor: [BOSS_W / 2, BOSS_ANCHOR_Y] }),
      keyboard: false
    });
  } else {
    m = L.marker([lat, lng], {
      icon: L.divIcon({ className: 'poi-marker poi-power', html: POI_SVG_POWER,
                        iconSize: [30, 30], iconAnchor: [15, 15] }),
      keyboard: false
    });
  }
  return m;
}

/* Reconcile one layer: add new ids, drop gone ids, restyle changed ones
 * (a team flip or an egg hatching swaps the marker in place). */
function drawPoiLayer(layer, kept, rows) {
  var seen = {};
  rows.forEach(function (r) {
    var kind = r[0], lat = r[1], lng = r[2], team = r[3], tier = r[4],
        dex = r[5], name = r[6], state = r[7], startMs = (r.length > 8 ? r[8] : 0),
        endMs = r[9], id = r[10], battle = r[11],
        players = (r.length > 12 ? r[12] : -1),
        defenders = (r.length > 13 ? r[13] : -1),
        defender_cp = (r.length > 14 ? r[14] : -1);
    var key = id || (lat.toFixed(6) + ',' + lng.toFixed(6));
    seen[key] = true;
    var styleKey = [kind, team, tier, dex, name, state, startMs, endMs, battle, players,
                    defenders, defender_cp].join('|');
    var cur = kept[key];
    if (cur) {
      if (cur._lat !== lat || cur._lng !== lng) { cur.marker.setLatLng([lat, lng]); cur._lat = lat; cur._lng = lng; }
      if (cur._style !== styleKey) {
        layer.removeLayer(cur.marker);
        cur.marker = makePoiMarker(kind, lat, lng, team, tier, name, state, endMs, dex, players,
                                   startMs, defenders, defender_cp);
        bindPoiTap(cur.marker, kind, lat, lng, team, tier, name, state, endMs, battle, dex, players,
                   startMs, defenders, defender_cp);
        layer.addLayer(cur.marker);
        cur._style = styleKey;
      }
      cur.row = r;
      return;
    }
    var marker = makePoiMarker(kind, lat, lng, team, tier, name, state, endMs, dex, players,
                               startMs, defenders, defender_cp);
    bindPoiTap(marker, kind, lat, lng, team, tier, name, state, endMs, battle, dex, players,
               startMs, defenders, defender_cp);
    layer.addLayer(marker);
    kept[key] = { marker: marker, _lat: lat, _lng: lng, _style: styleKey, row: r };
  });
  Object.keys(kept).forEach(function (key) {
    if (!seen[key]) { layer.removeLayer(kept[key].marker); delete kept[key]; }
  });
}

/* ---- overlapping markers -------------------------------------------------- */

/* Up to 300 stops make a tap land on whatever overlaps on screen. Markers
 * within a fingertip of each other go into a short chooser instead of a guess.
 * The tapped marker itself must be on the map (kept entries carry its row), so
 * a single hit keeps the exact old path. */
var POI_CHOOSER_PX = 22;
var POI_CHOOSER_MAX = 8;

function markerPoint(marker) {
  if (!marker || !marker.getLatLng || !map.latLngToContainerPoint) return null;
  try { return map.latLngToContainerPoint(marker.getLatLng()); } catch (e) { return null; }
}

function nearbyPoiHits(marker) {
  var at = markerPoint(marker);
  if (!at) return [];
  var hits = [];
  [ [poiMarkers.stop, LAYER_STOP], [poiMarkers.gym, LAYER_GYM],
    [poiMarkers.raid, LAYER_RAID], [poiMarkers.power, LAYER_POWER]
  ].forEach(function (pair) {
    if (!(poiMask & pair[1])) return;   // a switched-off layer is not visible
    Object.keys(pair[0]).forEach(function (key) {
      var cur = pair[0][key];
      if (!cur || !cur.row) return;
      var p = markerPoint(cur.marker);
      if (!p) return;
      var dx = p.x - at.x, dy = p.y - at.y;
      var d = Math.sqrt(dx * dx + dy * dy);
      if (d <= POI_CHOOSER_PX) hits.push({ cur: cur, d: d });
    });
  });
  hits.sort(function (a, b) { return a.d - b.d; });
  return hits;
}

function poiRowFields(r) {
  return { kind: r[0], lat: r[1], lng: r[2], team: r[3], tier: r[4], dex: r[5],
           name: r[6], state: r[7], startMs: (r.length > 8 ? r[8] : 0), endMs: r[9],
           battle: r[11], players: (r.length > 12 ? r[12] : -1),
           defenders: (r.length > 13 ? r[13] : -1),
           defender_cp: (r.length > 14 ? r[14] : -1) };
}

function poiRowLabel(r) {
  var f = poiRowFields(r);
  return poiLabel(f.kind, f.team, f.tier, f.name, f.state, f.endMs, f.battle,
                  f.dex, f.players, f.startMs, f.defenders, f.defender_cp);
}

/* Direct taps and chooser rows share one activation path, so a selected row
 * sees the same dialog as a clean single tap. */
function activatePoi(f) {
  var label = poiLabel(f.kind, f.team, f.tier, f.name, f.state, f.endMs, f.battle,
                       f.dex, f.players, f.startMs, f.defenders, f.defender_cp);
  // Raids, eggs and scheduled Max Battles open the full dialog in one tap,
  // led by the boss block (sprite, tier, time left, lobby); the label row
  // then names the place it sits on. Plain landmarks keep their label.
  var info = poiInfo(f);
  setPin(f.lat, f.lng, info ? poiPlaceLabel(f) : label, info);
}

function showPoiChooser(hits) {
  removePin();
  chooserHits = hits.slice(0, POI_CHOOSER_MAX);
  var rows = '';
  for (var i = 0; i < chooserHits.length; i++) {
    var r = chooserHits[i].cur.row || [];
    rows += '<div class="chooser-row" onclick="chooseNearby(' + i + ')">' +
            escHtml(poiRowLabel(r)) + '</div>';
  }
  var ll = [0, 0];
  var first = chooserHits[0] && chooserHits[0].cur.marker;
  if (first && first.getLatLng) {
    try { ll = first.getLatLng(); } catch (e2) {}
  }
  L.popup({ closeButton: false, autoPan: true, className: 'pgs-chooser-popup' })
    .setLatLng(ll)
    .setContent('<div class="poi-chooser" id="poi-chooser">' +
                '<div class="chooser-title">Nearby here (' + hits.length + ')</div>' +
                rows + '</div>')
    .openOn(map);
}

window.chooseNearby = function (i) {
  var h = chooserHits[i];
  if (!h || !h.cur || !h.cur.row) return;
  var f = poiRowFields(h.cur.row);
  clearChooser();
  activatePoi(f);
};

function bindPoiTap(marker, kind, lat, lng, team, tier, name, state, endMs, battle, dex, players,
                    startMs, defenders, defender_cp) {
  marker.on('click', function (e) {
    if (L.DomEvent && L.DomEvent.stopPropagation) L.DomEvent.stopPropagation(e);
    var hits = nearbyPoiHits(marker);
    if (hits.length > 1) { showPoiChooser(hits); return; }
    activatePoi({ kind: kind, lat: lat, lng: lng, team: team, tier: tier, name: name,
                  state: state, startMs: startMs, endMs: endMs, battle: battle, dex: dex,
                  players: players, defenders: defenders, defender_cp: defender_cp });
  });
}

function drawPois(rows) {
  var stops = [], gyms = [], raids = [], powers = [];
  rows.forEach(function (r) {
    if (!r || r.length < 10) return;
    if (r[0] === 0) stops.push(r);
    else if (r[0] === 1) gyms.push(r);
    else if (r[0] === 2) raids.push(r);
    else if (r[0] === 3) powers.push(r);
  });
  drawPoiLayer(stopLayer, poiMarkers.stop, stops);
  drawPoiLayer(gymLayer, poiMarkers.gym, gyms);
  drawPoiLayer(raidLayer, poiMarkers.raid, raids);
  drawPoiLayer(powerLayer, poiMarkers.power, powers);
}

/* force: send the mask now even when it is 0 -- the poll is also how a
 * switch change reaches native (and gets saved as map_layers), and with
 * everything off the timer is stopped, so a toggle pushes it itself. */
function pollPois(force) {
  if (!registered() || !window.PGS.getPoisJson) return;
  if (poiMask === 0 && force !== true) return;   // everything off: polling stops
  try {
    var r = JSON.parse(PGS.getPoisJson(poiGen, poiMask));
    if (typeof r.gen !== 'number' || r.gen === -1) return;
    if (r.gen === poiGen) return;   // unchanged version: no redraw
    poiGen = r.gen;
    if (r.now) { poiNow = r.now; poiNowLocal = Date.now(); }
    if (r.poi) drawPois(r.poi);
  } catch (e) {}
}

function applyLayers() {
  var on = [
    [LAYER_STOP, stopLayer, 'chip-stop'],
    [LAYER_GYM, gymLayer, 'chip-gym'],
    [LAYER_RAID, raidLayer, 'chip-raid'],
    [LAYER_POWER, powerLayer, 'chip-power']
  ];
  on.forEach(function (t) {
    var bit = t[0], layer = t[1];
    var chip = document.getElementById(t[2]);
    if (poiMask & bit) {
      try { map.addLayer(layer); } catch (e) {}
      if (chip) chip.classList.remove('off');
    } else {
      try { map.removeLayer(layer); } catch (e) {}
      if (chip) chip.classList.add('off');
    }
  });
  // The mask rides the next poll; with everything off polling stops, and
  // switching any layer back on restarts it at once.
  if (poiMask === 0) {
    if (poiTimer) { clearInterval(poiTimer); poiTimer = null; }
  } else {
    if (!poiTimer && registered()) {
      poiTimer = setInterval(pollPois, REFRESH_MS);
      pollPois();
    }
  }
}

function toggleLayer(bit) {
  poiMask ^= bit;
  applyLayers();
  pollPois(true);   // save the switch now, not on the next tick
}

function wireChips() {
  var chips = [
    ['chip-stop', LAYER_STOP], ['chip-gym', LAYER_GYM],
    ['chip-raid', LAYER_RAID], ['chip-power', LAYER_POWER]
  ];
  var icons = {
    'chip-stop': POI_SVG_STOP, 'chip-gym': POI_SVG_GYM,
    'chip-raid': POI_SVG_RAID, 'chip-power': POI_SVG_POWER
  };
  chips.forEach(function (c) {
    var el = document.getElementById(c[0]);
    if (!el) return;
    // Icon-only: the static HTML title ("toggle stops" etc.) stays as the
    // accessible name; text labels overflowed small screens, so the art
    // (same POI_SVG_* set as the markers) rides alone.
    try {
      el.innerHTML = '<span class="chip-icon">' + icons[c[0]] + '</span>';
    } catch (e) {}
    el.onclick = function () { toggleLayer(c[1]); };
  });
}

/* ---- state --------------------------------------------------------------- */

/* quiet: the periodic auto-refresh -- move the player marker and redraw the
 * favourites, but never pan the map out from under the operator. */
var stateInFlight = false;
function refresh(quiet) {
  if (stateInFlight || !registered()) return;
  stateInFlight = true;
  try {
    var s = JSON.parse(PGS.getStateJson());
    if (s.pos) drawPos(s.pos);
    drawRoute(s.route);
    drawFavs(s.fav || []);
    if (!poiMaskAdopted && typeof s.layers === 'number') {
      poiMaskAdopted = true;
      poiMask = s.layers & 15;
      applyLayers();
    }
    if (quiet !== true && s.pos && s.pos.valid && !activePin) {
      map.setView([s.pos.lat, s.pos.lng], Math.max(map.getZoom(), 16), { animate: true });
    }
  } catch (e) {
    toast('bad state: ' + e);
  }
  stateInFlight = false;
}

var stateTimer = null;
function startPoiPolling() {
  if (poiTimer || !registered()) return;
  // Attaches the enabled layers for the current mask AND starts the POI
  // poll (first poll + interval) when any is on. Starting a second interval
  // here as well overwrote poiTimer and orphaned the first one, which then
  // polled forever; clearInterval only ever saw the second.
  applyLayers();
  if (!stateTimer) stateTimer = setInterval(function () { refresh(true); }, REFRESH_MS);
}

/* ---- map interactions ---------------------------------------------------- */

map.on('click', function (e) {
  dismissKeyboard();
  hideSearchResults();
  var now = Date.now();
  if (now - lastPinTime < 350) return;

  if (activePin || chooserHits.length) {
    // Tapping away closes the dialog or chooser without placing a new pin
    removePin();
    return;
  }
  // Nothing active: tap places a new pin
  setPin(e.latlng.lat, e.latlng.lng);
});

document.getElementById('btn-home').onclick = function () {
  dismissKeyboard();
  if (playerPos && playerPos.valid) {
    map.setView([playerPos.lat, playerPos.lng], Math.max(map.getZoom(), HOME_ZOOM));
  } else {
    map.setView([TSQ.lat, TSQ.lng], TSQ.zoom);
  }
};

document.getElementById('btn-close').onclick = function () {
  dismissKeyboard();
  if (window.PGS) PGS.close();
};

/* A swipe/pinch never fires 'click', so without these the keyboard raised by
   the search box survives any map pan or zoom. movestart covers pans, drags
   and programmatic setView pans; zoomstart covers pinch zoom. */
function onMapGesture() { dismissKeyboard(); hideSearchResults(); }
map.on('dragstart', onMapGesture);
map.on('movestart', onMapGesture);
map.on('zoomstart', onMapGesture);

/* ---- search bar (coords or place) ---------------------------------------- */

function parseCoords(text) {
  if (!text) return null;
  text = text.trim();
  var pair = text.match(/^([+-]?\d+(?:\.\d+)?)\s*[,;\s]\s*([+-]?\d+(?:\.\d+)?)$/);
  if (pair) {
    var lat = parseFloat(pair[1]), lng = parseFloat(pair[2]);
    if (!isNaN(lat) && !isNaN(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
      return { lat: lat, lng: lng };
    }
  }
  var card = text.match(/^(\d+(?:\.\d+)?)\s*°?\s*([NSns])\s*[,;\s]\s*(\d+(?:\.\d+)?)\s*°?\s*([EWew])$/);
  if (card) {
    var cLat = parseFloat(card[1]) * (/s/i.test(card[2]) ? -1 : 1);
    var cLng = parseFloat(card[3]) * (/w/i.test(card[4]) ? -1 : 1);
    if (cLat >= -90 && cLat <= 90 && cLng >= -180 && cLng <= 180) {
      return { lat: cLat, lng: cLng };
    }
  }
  return null;
}

function applySearchResult(lat, lng) {
  removePin();
  map.setView([lat, lng], Math.max(map.getZoom(), 16), { animate: true });
  setPin(lat, lng);
  setTimeout(function () {
    if (map.invalidateSize) map.invalidateSize();
    if (map.panTo) map.panTo([lat, lng]);
  }, 300);
}

/* Place search: ask Nominatim for up to five hits, biased (not bounded) to
 * the current view. One hit pins straight away; several go into a short list
 * under the search box. Only one place request is ever in flight. */
var searchInFlight = false;
var searchHits = [];

function hideSearchResults() {
  searchHits = [];
  var box = document.getElementById('search-results');
  if (!box) return;
  box.innerHTML = '';
  box.classList.add('hidden');
}

function showSearchResults(data) {
  var box = document.getElementById('search-results');
  if (!box) return;
  searchHits = data;
  var rows = '';
  for (var i = 0; i < searchHits.length; i++) {
    var name = String(searchHits[i].display_name || '');
    if (name.length > 60) name = name.slice(0, 59) + '\u2026';
    rows += '<div class="search-result" onclick="chooseSearchResult(' + i + ')">' +
            escHtml(name) + '</div>';
  }
  box.innerHTML = rows;
  box.classList.remove('hidden');
}

window.chooseSearchResult = function (i) {
  var h = searchHits[i];
  if (!h) return;
  var lat = parseFloat(h.lat), lng = parseFloat(h.lon);
  hideSearchResults();
  if (!isNaN(lat) && !isNaN(lng)) applySearchResult(lat, lng);
};

function doSearch(query) {
  if (!query || !query.trim()) return;
  query = query.trim();

  dismissKeyboard();
  hideSearchResults();

  var coords = parseCoords(query);
  if (coords) {
    applySearchResult(coords.lat, coords.lng);
    return;
  }
  if (searchInFlight) return;   // one place request at a time

  toast('searching...', 2000);
  var url = 'https://nominatim.openstreetmap.org/search?format=json&limit=5';
  try {
    if (map.getBounds) {
      var b = map.getBounds();
      var sw = b && b.getSouthWest ? b.getSouthWest() : null;
      var ne = b && b.getNorthEast ? b.getNorthEast() : null;
      if (sw && ne) {
        // viewbox = west,north,east,south: a ranking bias, NOT bounded=1.
        url += '&viewbox=' + sw.lng + ',' + ne.lat + ',' + ne.lng + ',' + sw.lat;
      }
    }
  } catch (e) {}
  url += '&q=' + encodeURIComponent(query);

  searchInFlight = true;
  fetch(url, { headers: { 'Accept': 'application/json' } })
    .then(function (res) { return res.json(); })
    .then(function (data) {
      searchInFlight = false;
      var valid = [];
      if (data && data.length) {
        for (var i = 0; i < data.length; i++) {
          var d = data[i];
          if (d && !isNaN(parseFloat(d.lat)) && !isNaN(parseFloat(d.lon))) valid.push(d);
        }
      }
      if (valid.length === 1) {
        applySearchResult(parseFloat(valid[0].lat), parseFloat(valid[0].lon));
      } else if (valid.length > 1) {
        showSearchResults(valid);
      } else {
        toast('location not found');
      }
    })
    .catch(function () {
      searchInFlight = false;
      toast('search failed');
    });
}

var sInput = document.getElementById('search-input');
var sClear = document.getElementById('search-clear');
if (sInput) {
  sInput.addEventListener('input', function () {
    if (sClear) sClear.classList.toggle('hidden', !sInput.value);
  });
  sInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      doSearch(sInput.value);
    } else if (e.key === 'Escape') {
      dismissKeyboard();
      hideSearchResults();
    }
  });
}
if (sClear) {
  sClear.onclick = function () {
    if (sInput) {
      sInput.value = '';
      sInput.focus();
    }
    sClear.classList.add('hidden');
    hideSearchResults();
  };
}

/* ---- boot ---------------------------------------------------------------- */

// First paint is the seeded baseline; the real position replaces it as soon as
// the bridge answers. Retry briefly -- RegisterNatives lands during payload
// init, which can beat or lose this page's load.
var tries = 0;
(function poll() {
  if (registered()) { wireChips(); refresh(); startPoiPolling(); return; }
  if (++tries < 40) setTimeout(poll, 250);
  else toast('bridge not registered yet');
})();
