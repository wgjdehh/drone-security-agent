// Turns an incident into concrete next steps for the drone and for a person, constrained by the drone's
// own state (battery, wind, link, whether it is docked). A recommendation the drone cannot carry out is
// replaced by one it can, and the reason is stated.

import { ZONES } from './site.js';

export function recommend(inc, tel) {
  const z = inc.zone && ZONES[inc.zone] ? ZONES[inc.zone].name.toLowerCase() : 'the area';
  const airborne = tel && tel.mode !== 'DOCKED';
  const lowBat = tel && tel.battery < 30;
  const windy = tel && tel.wind > 12;
  const canFly = tel && !lowBat && !windy && (airborne || tel.battery >= 50);
  const why = [];
  if (tel && lowBat) why.push(`battery ${tel.battery}%`);
  if (tel && windy) why.push(`wind ${tel.wind} m/s`);
  const fallback = `Drone cannot take this task (${why.join(', ') || 'docked and charging'}); rely on the dock camera and fixed cameras.`;

  switch (inc.type) {
    case 'intrusion':
      return {
        drone: canFly ? `Track the person from 30 m with a 20 m stand-off; spotlight on; record continuously. If lost, search ${z} and adjacent zones.` : fallback,
        human: 'Call the on-site guard now. If the person is inside the fence line, call the police. Do not approach alone.',
      };
    case 'loitering':
      return {
        drone: canFly ? `Hold over ${z} at 25 m, spotlight on, record; play the recorded warning on the speaker after 60 s.` : fallback,
        human: 'Notify the on-call guard; review the clip before deciding to dispatch.',
      };
    case 'suspicious_vehicle':
      if (inc.sub === 'circling') return {
        drone: canFly ? 'On the next pass, drop to 20 m over the perimeter road to capture the plate; keep the vehicle in frame.' : fallback,
        human: 'Add the vehicle to the watchlist; share the plate with the security provider.',
      };
      if (inc.sub === 'lookalike') return {
        drone: canFly ? `Fly to ${z} at 25 m with the spotlight to read the plate and confirm it is not the registered vehicle.` : fallback,
        human: 'Call the owner to confirm where their vehicle is; treat the newcomer as unknown until confirmed.',
      };
      return {
        drone: canFly ? `Fly to ${z} at 25 m to capture the plate and occupants; follow if it moves deeper into the site.` : fallback,
        human: 'Check whether a visitor or delivery was expected; if not, dispatch the guard.',
      };
    case 'tailgating':
      return {
        drone: canFly ? 'Follow the second vehicle to where it parks; capture the plate and anyone who gets out.' : fallback,
        human: 'Check the gate access log; challenge the second vehicle at the driveway.',
      };
    case 'fire':
      return {
        drone: canFly ? `Hold 40 m upwind of ${z} for an overview; keep clear of the smoke column; stream to responders.` : fallback,
        human: 'Call the fire service now and start the site evacuation procedure.',
      };
    case 'drone_safety':
      if (inc.sub === 'battery_critical' || inc.sub === 'battery_low') return {
        drone: 'Abort the current task and return to the dock now; resume coverage after charging.',
        human: `Expect a coverage gap of about 20 min while charging; switch to fixed cameras.${inc.sub === 'battery_low' ? ' Check why the mission return threshold did not fire.' : ''}`,
      };
      if (inc.sub === 'high_wind') return { drone: 'Descend to 30 m and hold position near the dock; avoid long transits until gusts drop below 12 m/s.', human: 'Monitor the wind; postpone the next patrol leg if gusts continue.' };
      return { drone: 'Move closer to the dock to recover the radio link; switch to the backup link if available.', human: 'Expect delayed video; do not rely on live commands until the link recovers.' };
    case 'sensor_integrity':
      if (inc.sub === 'frozen_feed') return { drone: 'Restart the video encoder or switch to the backup stream.', human: 'Treat detections from this window as unverified; review the recording after the feed recovers.' };
      if (inc.sub === 'gps_jump') return { drone: 'Switch to vision-based positioning and hold position until GNSS recovers.', human: 'Check for GNSS interference or spoofing near the site.' };
      return { drone: 'Recalibrate the gimbal and re-check the geo-registration of the camera.', human: 'Treat zone labels as unreliable until recalibrated.' };
    default:
      return { drone: 'Continue the mission.', human: 'No action needed.' };
  }
}
