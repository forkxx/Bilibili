"""Acha a webcam sobreposta no gameplay.

1. Detecta rostos (Haar cascade do OpenCV) em vários frames do vídeo e fica com a
   posição que se repete (a webcam fica parada; rostos de unidades do jogo não).
2. A moldura da webcam é uma borda que aparece em todos os frames. Partindo do
   rosto, procura para cada lado a primeira linha de bordas "persistentes"
   (presentes na maioria dos frames). Se chegar na borda da tela, usa a tela.
3. Recorta um pouco para dentro, para não pegar a moldura.

Resultado em coordenadas normalizadas (0 a 1): {"x", "y", "w", "h", "ar"}, onde
"ar" é a proporção em pixels (largura/altura) da área da câmera.
"""

from __future__ import annotations


def _faces(gray_frames):
    import cv2

    cascade = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
    out = []
    for g in gray_frames:
        h = g.shape[0]
        dets = cascade.detectMultiScale(g, scaleFactor=1.1, minNeighbors=5,
                                        minSize=(max(20, h // 30),) * 2, maxSize=(h // 2, h // 2))
        out.append([tuple(int(v) for v in d) for d in dets])
    return out


def _stable_face(per_frame, n_frames):
    """Rosto que aparece no mesmo lugar em vários frames (mediana do grupo)."""
    import numpy as np

    flat = [f for dets in per_frame for f in dets]
    if not flat:
        return None
    best, best_n = None, 0
    for x, y, w, h in flat:
        cx, cy = x + w / 2, y + h / 2
        group = [f for f in flat if abs(f[0] + f[2] / 2 - cx) < w * 0.6 and abs(f[1] + f[3] / 2 - cy) < h * 0.6
                 and 0.6 < f[2] / w < 1.6]
        if len(group) > best_n:
            best, best_n = group, len(group)
    if best_n < max(2, int(n_frames * 0.3)):
        return None
    return tuple(int(v) for v in np.median(np.array(best), axis=0))


def _persistent_edges(frames_bgr):
    """Fração dos frames em que cada pixel é borda (Canny em cada canal de cor, para pegar moldura
    colorida sobre fundo de brilho parecido)."""
    import cv2
    import numpy as np

    acc = None
    for f in frames_bgr:
        e = np.zeros(f.shape[:2], bool)
        for ch in cv2.split(f):
            e |= cv2.Canny(ch, 50, 150) > 0
        e = e.astype(np.float32)
        # Engrossa 1px para tolerar compressão e pequenos deslocamentos
        e = cv2.dilate(e, np.ones((3, 3), np.uint8))
        acc = e if acc is None else acc + e
    return acc / len(frames_bgr)


def _scan(E, tstd, face, start: int, stop: int, axis: str, thr: float = 0.85):
    """Procura de start até stop (para fora do rosto) a coluna (axis='x') ou linha ('y') que é a moldura.

    Candidatas: bordas retas presentes em quase todos os frames que acompanham o rosto de ponta a
    ponta (texturas do jogo não formam linhas assim). Entre elas, a moldura é a que tem o jogo
    (que muda o tempo todo) do lado de fora e o fundo da webcam (parado) do lado de dentro; linhas
    do cenário atrás de você têm a webcam dos dois lados. Sem nenhuma assim, fica a mais próxima.
    """
    fx, fy, fw, fh = face
    H, W = E.shape
    step = 1 if stop > start else -1
    if axis == "x":
        a, b = max(0, fy - fh // 2), min(H, fy + fh + fh // 2)
        size = W
    else:
        a, b = max(0, fx - fw // 2), min(W, fx + fw + fw // 2)
        size = H
    strip = max(6, size // 40)

    def motion(p0: int, p1: int) -> float:
        p0, p1 = max(0, min(p0, p1)), min(size, max(p0, p1))
        if p1 <= p0:
            return 0.0
        region = tstd[a:b, p0:p1] if axis == "x" else tstd[p0:p1, a:b]
        return float(region.mean())

    first = None
    for p in range(start, stop, step):
        line = E[a:b, p] if axis == "x" else E[p, a:b]
        if not (line.size and (line >= 0.8).mean() >= thr):
            continue
        if first is None:
            first = p
        outside = motion(p + step * 2, p + step * (2 + strip * 2))
        inside = motion(p - step * 2, p - step * (2 + strip))
        if outside - inside >= 3:
            return p  # a mais próxima do rosto com jogo do lado de fora
    return first


def _trim_border(mean_img, tstd, p: int, inward: int, span: tuple[int, int], axis: str, limit: int) -> int:
    """Anda para dentro enquanto a coluna/linha for moldura: parada no tempo e de cor uniforme."""
    a, b = span
    for _ in range(limit):
        q = p + inward
        if axis == "x":
            if not 0 <= q < mean_img.shape[1]:
                break
            col_t, col_m = tstd[a:b, q], mean_img[a:b, q]
        else:
            if not 0 <= q < mean_img.shape[0]:
                break
            col_t, col_m = tstd[q, a:b], mean_img[q, a:b]
        if col_t.mean() > 4 or col_m.std() > 14:
            break
        p = q
    return p


def detect(frames_bgr) -> dict | None:
    """frames_bgr: lista de frames (numpy BGR) do mesmo vídeo."""
    import cv2

    if not frames_bgr:
        return None
    gray = [cv2.cvtColor(f, cv2.COLOR_BGR2GRAY) for f in frames_bgr]
    H, W = gray[0].shape
    face = _stable_face(_faces(gray), len(gray))
    if face is None:
        return None
    fx, fy, fw, fh = face
    E = _persistent_edges(frames_bgr)
    import numpy as np

    stack = np.stack(gray).astype(np.float32)
    mean_img, tstd = stack.mean(axis=0), stack.std(axis=0)

    reach_x, reach_y = int(fw * 4), int(fh * 3.5)
    left = _scan(E, tstd, face, max(0, fx - 2), max(-1, fx - reach_x), "x")
    right = _scan(E, tstd, face, min(W - 1, fx + fw + 2), min(W, fx + fw + reach_x), "x")
    vspan = (max(0, fy - fh // 2), min(H, fy + fh + fh // 2))
    lim_x, lim_y = max(4, W // 25), max(4, H // 25)
    x0 = _trim_border(mean_img, tstd, left, 1, vspan, "x", lim_x) + 1 if left is not None else (0 if fx - reach_x <= 0 else None)
    x1 = _trim_border(mean_img, tstd, right, -1, vspan, "x", lim_x) - 1 if right is not None else (W - 1 if fx + fw + reach_x >= W else None)

    top = _scan(E, tstd, face, max(0, fy - 2), max(-1, fy - reach_y), "y")
    bottom = _scan(E, tstd, face, min(H - 1, fy + fh + 2), min(H, fy + fh + reach_y), "y")
    hspan = (max(0, fx - fw // 2), min(W, fx + fw + fw // 2))
    y0 = _trim_border(mean_img, tstd, top, 1, hspan, "y", lim_y) + 1 if top is not None else (0 if fy - reach_y <= 0 else None)
    y1 = _trim_border(mean_img, tstd, bottom, -1, hspan, "y", lim_y) - 1 if bottom is not None else (H - 1 if fy + fh + reach_y >= H else None)

    found = all(v is not None for v in (x0, x1, y0, y1))
    if found:
        bw, bh = x1 - x0, y1 - y0
        ar = bw / max(1, bh)
        # Caixa plausível: contém o rosto com folga e tem formato de webcam
        found = bw >= fw * 1.3 and bh >= fh * 1.3 and 0.6 <= ar <= 2.6 and bw <= W * 0.75 and bh <= H * 0.9
    if found:
        # Um pouco para dentro, para não pegar a moldura
        ix, iy = max(2, int(bw * 0.02)), max(2, int(bh * 0.02))
        x0, x1, y0, y1 = x0 + ix, x1 - ix, y0 + iy, y1 - iy
        source = "moldura"
    else:
        # Sem moldura clara: enquadra ao redor do rosto (formato 3:2)
        bw = min(W, int(fw * 3.4))
        bh = min(H, int(bw / 1.5))
        cx, cy = fx + fw / 2, fy + fh * 0.75
        x0 = int(min(max(0, cx - bw / 2), W - bw))
        y0 = int(min(max(0, cy - bh / 2), H - bh))
        x1, y1 = x0 + bw, y0 + bh
        source = "rosto"
    w, h = x1 - x0, y1 - y0
    return {"x": round(x0 / W, 4), "y": round(y0 / H, 4), "w": round(w / W, 4), "h": round(h / H, 4),
            "ar": round(w / max(1, h), 3), "source": source,
            "face": [round(fx / W, 4), round(fy / H, 4), round(fw / W, 4), round(fh / H, 4)]}
