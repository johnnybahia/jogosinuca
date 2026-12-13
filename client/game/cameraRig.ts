import * as THREE from 'three';
import { BALL_R, FELT_Y, HL, HW } from '../../shared/table';

export type CamMode = 'aim' | 'top' | 'follow' | 'menu';

const damp = (cur: number, target: number, rate: number, dt: number): number => cur + (target - cur) * (1 - Math.exp(-rate * dt));

/**
 * Câmera da mesa. `aim`: atrás da branca olhando para onde vai a tacada. `top`: de cima. `follow`: acompanha a jogada.
 * `menu`: giro lento em volta da mesa para o menu.
 */
export class CameraRig {
  camera = new THREE.PerspectiveCamera(42, 1, 0.03, 40);
  mode: CamMode = 'menu';
  /** ângulo da mira (rad, plano da física) */
  aimAngle = 0;
  /** alvo (plano da física) */
  tx = 0;
  ty = 0;
  pitch = 0.5;
  dist = 1.05;
  private cur = { x: 0, y: FELT_Y + BALL_R, z: 0, yaw: 0, pitch: 0.5, pEff: 0.5, dist: 1.05, fov: 42, topK: 0 };
  private target = new THREE.Vector3();
  private t = 0;
  userPitch = 0.5;
  userDist = 1.05;
  /** zoom da vista de cima (1 = mesa inteira) */
  topZoom = 1;
  /** vista da mesa: câmera alta e fixa, mesa toda na tela, a mira continua funcionando */
  overview = false;
  /** elevação do taco visível (rad; 0 = sem taco): a câmera fica sempre acima dele, senão o cabo passa por ela */
  cueElev = 0;
  /** 0..1: baixa a câmera da base até a linha do taco (altura da bola); o jogador ajusta à mão */
  lowK = 0;
  private lowCur = 0;
  /** vista de contato: câmera de perto no ponto onde a branca toca a bola alvo (ou na primeira tabela) */
  contactMode = false;
  contactFocus: { x: number; y: number } | null = null;
  contactDist = 0.5;
  /** o jogador mexeu no zoom nesta jogada: o enquadramento automático não mexe na distância */
  manualZoom = false;
  /** pontos (plano da física) que precisam caber na tela: branca, bola alvo, caçapa */
  frame: { x: number; y: number }[] | null = null;
  private fit = new THREE.PerspectiveCamera(42, 1, 0.03, 40);
  /** distância atual da câmera (para escalar as linhas de mira) */
  get curDist(): number {
    return this.cur.dist;
  }
  private fitV = new THREE.Vector3();
  aspect = 1;
  private shake = 0;
  /** segundos de retorno suave (depois da tacada) */
  calm = 0;
  /** só para depuração: câmera fixa [x,y,z, alvoX,alvoY,alvoZ] */
  override: number[] | null = null;

  setAspect(w: number, h: number): void {
    this.aspect = w / h;
    this.camera.aspect = this.aspect;
    this.camera.updateProjectionMatrix();
  }

  kick(a: number): void {
    this.shake = Math.max(this.shake, a);
  }

  /** Distância necessária para a mesa inteira caber na tela vista de cima. */
  private topDist(): number {
    const fov = (this.camera.fov * Math.PI) / 180;
    const needV = (HW + 0.2) / Math.tan(fov / 2);
    const needH = (HL + 0.2) / (Math.tan(fov / 2) * this.aspect);
    return Math.max(needV, needH) * 1.0;
  }

  /** Menor distância (a partir de `from`) em que todos os pontos aparecem na tela com margem. */
  private fitDist(cx: number, cy: number, yaw: number, pitch: number, fov: number, from: number, max: number, pts: { x: number; y: number }[]): number {
    const f = this.fit;
    f.fov = fov;
    f.aspect = this.aspect;
    f.updateProjectionMatrix();
    const ty = FELT_Y + BALL_R * 1.4;
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    let d = from;
    for (; d < max; d *= 1.07) {
      f.position.set(cx + Math.cos(yaw) * cp * d, ty + sp * d, -cy + Math.sin(yaw) * cp * d);
      f.up.set(0, 1, 0);
      f.lookAt(cx, ty, -cy);
      f.updateMatrixWorld(true);
      let ok = true;
      for (const p of pts) {
        this.fitV.set(p.x, FELT_Y + BALL_R, -p.y).project(f);
        // margens maiores embaixo (taco e controles) e nos lados (botão de força e efeito)
        if (this.fitV.z > 1 || Math.abs(this.fitV.x) > 0.8 || this.fitV.y > 0.78 || this.fitV.y < -0.55) {
          ok = false;
          break;
        }
      }
      if (ok) return d;
    }
    return max;
  }

  update(dt: number, follow?: { x: number; y: number; high?: boolean; yaw?: number }): void {
    this.t += dt;
    if (this.override) {
      const o = this.override;
      this.camera.position.set(o[0]!, o[1]!, o[2]!);
      this.camera.lookAt(o[3]!, o[4]!, o[5]!);
      return;
    }
    const sc = this.cur;
    let gx = this.tx;
    let gy = this.ty;
    let gYaw = 0;
    let gPitch = this.userPitch;
    let gDist = this.userDist;
    let gTop = 0;
    let fovT = 42;
    const narrow = Math.max(0, 1 - this.aspect);
    if (this.mode === 'aim') {
      gYaw = -this.aimAngle + Math.PI; // câmera atrás: oposta à direção (física -> cena: z = -y)
      // aspecto vertical (celular): abre o campo de visão para a mesa caber na largura
      fovT = 42 + narrow * 40;
      gDist *= 1 + narrow * 0.25;
      if (this.contactMode && this.contactFocus && !this.overview) {
        gx = this.contactFocus.x;
        gy = this.contactFocus.y;
        gPitch = Math.max(this.userPitch, 0.62);
        gDist = this.contactDist * (1 + narrow * 0.25);
      } else if (this.overview) {
        gx = 0;
        gy = 0;
        gYaw = Math.PI / 2;
        gPitch = 0.95;
        const corners = [-1, 1].flatMap((sx) => [-1, 1].map((sy) => ({ x: sx * (HL + 0.12), y: sy * (HW + 0.12) })));
        gDist = this.fitDist(0, 0, gYaw, gPitch, fovT, 1.2, 4.5, corners) * this.topZoom;
        // aproximando, o foco vai da mesa inteira para a branca (onde o taco mira)
        const k = Math.min(1, Math.max(0, (1 - this.topZoom) / 0.6));
        gx = this.tx * k;
        gy = this.ty * k;
      } else if (this.frame && this.frame.length > 1 && this.userDist > 0.6 && !this.manualZoom && this.lowCur < 0.03) {
        // enquadra branca, bola alvo e caçapa; o ponto de mira anda um pouco em direção a eles
        const c0 = this.frame[0]!;
        let mx = 0;
        let my = 0;
        for (const q of this.frame.slice(1)) {
          mx += q.x;
          my += q.y;
        }
        mx /= this.frame.length - 1;
        my /= this.frame.length - 1;
        gx = c0.x + (mx - c0.x) * 0.3;
        gy = c0.y + (my - c0.y) * 0.3;
        gDist = Math.max(gDist, this.fitDist(gx, gy, gYaw, gPitch, fovT, gDist, 3.2, this.frame));
      }
      // câmera baixa (linha do taco): desce até a altura da bola, chega mais perto e olha um pouco à frente, ao longo da mira
      if (!this.overview && this.lowCur > 0.001) {
        const k = this.lowCur;
        gPitch = gPitch * (1 - k) + 0.04 * k;
        gDist *= 1 - 0.28 * k;
        if (!(this.contactMode && this.contactFocus)) {
          gx += Math.cos(this.aimAngle) * 0.32 * k;
          gy += Math.sin(this.aimAngle) * 0.32 * k;
        }
      }
    } else if (this.mode === 'follow') {
      const f = follow ?? { x: this.tx, y: this.ty };
      gx = f.x;
      gy = f.y;
      gYaw = f.yaw ?? -this.aimAngle + Math.PI;
      gPitch = Math.max(this.userPitch, f.high ? 0.95 : 0.62);
      gDist = this.userDist * (f.high ? 1.0 : 1.55);
      fovT = 42 + narrow * 40;
      // depois da tacada: branca e bola atingida juntas na tela
      if (this.frame && this.frame.length > 1 && !f.high) {
        gx = this.frame.reduce((a, q) => a + q.x, 0) / this.frame.length;
        gy = this.frame.reduce((a, q) => a + q.y, 0) / this.frame.length;
      }
      if (this.frame && this.frame.length > 1 && !f.high) gDist = Math.max(gDist, this.fitDist(gx, gy, gYaw, gPitch, fovT, gDist, 3.2, this.frame));
    } else if (this.mode === 'top') {
      const kz = Math.min(1, Math.max(0, (1 - this.topZoom) / 0.6));
      gx = this.tx * kz;
      gy = this.ty * kz;
      gTop = 1;
      gYaw = Math.PI / 2;
      gPitch = 1.5;
      gDist = this.topDist() * this.topZoom;
      fovT = 40;
    } else {
      // menu
      gx = 0;
      gy = 0;
      gYaw = this.t * 0.07 + 0.6;
      gPitch = 0.42;
      gDist = 2.35;
      fovT = 38;
    }
    if (this.mode !== 'aim') this.calm = 0;
    else if (this.calm > 0) this.calm -= dt;
    this.lowCur += (this.lowK - this.lowCur) * (1 - Math.exp(-7 * dt));
    const rate = this.mode === 'follow' ? (follow?.high ? 3.2 : 2.2) : this.mode === 'top' ? 4.2 : this.mode === 'menu' ? 1.5 : this.calm > 0 ? 3 : 6.5;
    sc.x = damp(sc.x, gx, rate, dt);
    sc.z = damp(sc.z, -gy, rate, dt);
    // menor caminho no ângulo
    let dy = gYaw - sc.yaw;
    dy = ((dy + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
    sc.yaw += dy * (1 - Math.exp(-rate * dt));
    sc.pitch = damp(sc.pitch, gPitch, rate, dt);
    sc.dist = damp(sc.dist, gDist, rate, dt);
    sc.fov = damp(sc.fov, fovT, 3, dt);
    sc.topK = damp(sc.topK, gTop, 4, dt);

    // perto da tabela a câmera ficaria atrás da madeira e esconderia a bola: sobe em vez de sair da mesa
    let pitchEff = sc.pitch;
    if (this.mode === 'aim' || this.mode === 'follow') {
      const ux = Math.cos(sc.yaw);
      const uz = Math.sin(sc.yaw);
      const lim = (c: number, u: number, half: number): number => (Math.abs(u) < 1e-4 ? Infinity : u > 0 ? (half - c) / u : (-half - c) / u);
      const tn = Math.max(0.03, Math.min(lim(sc.x, ux, HL), lim(sc.z, uz, HW)));
      // a madeira da tabela só atrapalha quando a bola está colada nela: sobe o suficiente para o olhar passar por cima
      pitchEff = Math.min(1.2, Math.max(sc.pitch, Math.atan(0.1 / tn) * (1 - this.lowCur)));
      if (this.cueElev > 0) pitchEff = Math.max(pitchEff, Math.min(1.45, this.cueElev + 0.12));
    }
    sc.pEff = damp(sc.pEff, pitchEff, 8, dt);
    const cp = Math.cos(sc.pEff);
    const sp = Math.sin(sc.pEff);
    const ty = this.mode === 'top' || this.mode === 'menu' ? FELT_Y : FELT_Y + BALL_R * 1.4;
    this.target.set(sc.x, ty, sc.z);
    this.camera.position.set(sc.x + Math.cos(sc.yaw) * cp * sc.dist, ty + sp * sc.dist, sc.z + Math.sin(sc.yaw) * cp * sc.dist);
    if (this.shake > 0.0005) {
      this.camera.position.x += (Math.sin(this.t * 90) * this.shake) * 0.01;
      this.camera.position.y += (Math.cos(this.t * 77) * this.shake) * 0.01;
      this.shake *= Math.exp(-9 * dt);
    }
    if (Math.abs(this.camera.fov - sc.fov) > 0.01) {
      this.camera.fov = sc.fov;
      this.camera.updateProjectionMatrix();
    }
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(this.target);
  }

  /** Salta direto para o destino (sem animação). */
  snap(): void {
    for (let i = 0; i < 40; i++) this.update(0.1);
  }

  /** Ponto da mesa (plano da física) sob o ponteiro, ou null se não cruza o feltro. */
  pick(ndcX: number, ndcY: number): { x: number; y: number } | null {
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);
    const o = ray.ray.origin;
    const d = ray.ray.direction;
    if (Math.abs(d.y) < 1e-6) return null;
    const t = (FELT_Y + BALL_R - o.y) / d.y;
    if (t < 0) return null;
    return { x: o.x + d.x * t, y: -(o.z + d.z * t) };
  }
}
