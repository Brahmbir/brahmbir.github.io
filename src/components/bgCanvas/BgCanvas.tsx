import { useEffect, useRef } from "react";
import styles from "./BgCanvas.module.css";

import BoidSimulation from "./BoidSimulation";

export default function Bgcanvas() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const simulation = new BoidSimulation(canvas);
    simulation.start();
    // hold + drag with the mouse = predator chases the pointer; tap on touch = one dive.
    // Remove this line to switch the interaction off.
    // simulation.enableInteraction();
    return () => simulation.destroy();
  }, []);

  return (
    <>
      <div className={styles.hideBtn}>
        <div className={styles.tooltip}>⇐</div>
        <span className={styles.tooltiptext}>
          Move the pointer out of corner to go back
        </span>
      </div>
      <canvas id="canvas" className={styles.CAN} ref={canvasRef} />
    </>
  );
}
