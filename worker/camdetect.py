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


# ---------------------------------------------------------------- a sua câmera, pelas que você já confirmou

def _crop(img, box):
    h, w = img.shape[:2]
    x, y = int(round(box["x"] * w)), int(round(box["y"] * h))
    return img[y:y + int(round(box["h"] * h)), x:x + int(round(box["w"] * w))]


def _border(frames, x: float, y: float, w: float, h: float) -> float:
    """0 a 1: quanto o contorno da área é mesmo uma borda (a webcam termina e o jogo começa), na média dos frames."""
    import numpy as np

    H, W = frames[0].shape[:2]
    x0, x1, y0, y1 = int(round(x * W)), int(round((x + w) * W)), int(round(y * H)), int(round((y + h) * H))
    out = []
    for f in frames:
        g = f.astype(np.int16)
        for p, size, line in ((x0, W, lambda q: g[y0:y1, q]), (x1, W, lambda q: g[y0:y1, q]),
                              (y0, H, lambda q: g[q, x0:x1]), (y1, H, lambda q: g[q, x0:x1])):
            if p < 4 or p > size - 4:
                continue  # encostada na borda da tela
            out.append(float((np.abs(line(p - 3) - line(p + 2)).max(axis=1) > 24).mean()))
    return sum(out) / len(out) if out else 0.0


def match(frames_bgr, refs, width: int = 480) -> list[dict]:
    """Procura nos frames o fundo da sua webcam (parede, estante, cadeira), a partir de câmeras já conhecidas.

    refs: lista de (imagem, área) com a câmera certa. O miolo, onde fica o rosto, não conta na comparação.
    Devolve as áreas possíveis da mais parecida para a menos, com "score" de 0 a 1.
    """
    import cv2
    import numpy as np

    shrink = lambda im: cv2.resize(im, (width, int(width * im.shape[0] / im.shape[1])), interpolation=cv2.INTER_AREA)  # noqa: E731
    frames = [shrink(f) for f in frames_bgr[:: max(1, len(frames_bgr) // 4)][:4]]
    if not frames:
        return []
    H, W = frames[0].shape[:2]
    found = []
    for img, box in refs:
        base = _crop(shrink(img), box)
        if min(base.shape[:2]) < 16:
            continue
        for scale in (0.9, 1.0, 1.12):
            t = cv2.resize(base, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
            h, w = t.shape[:2]
            if h >= H or w >= W:
                continue
            m = np.full((h, w), 255, np.uint8)
            m[int(h * 0.3):, int(w * 0.2):int(w * 0.8)] = 0
            acc = None
            for f in frames:
                r = cv2.matchTemplate(f, t, cv2.TM_CCOEFF_NORMED, mask=m)
                r[~np.isfinite(r)] = 0
                acc = r if acc is None else acc + r
            _, v, _, (x, y) = cv2.minMaxLoc(acc / len(frames))
            # As cenas do OBS mudam pouco: o mesmo tamanho e a mesma coluna de uma câmera conhecida valem mais
            same_x = abs(x / W - box["x"]) < 0.02
            v = min(1.0, v + (0.08 if same_x else 0) - (0 if scale == 1.0 else 0.08))
            if same_x and scale == 1.0:
                x = box["x"] * W
                if abs(y / H - box["y"]) < 0.01:
                    y = box["y"] * H
            bw, bh = box["w"] * scale, box["h"] * scale
            v = float(v) * 0.85 + 0.15 * _border(frames, x / W, y / H, bw, bh)
            found.append({"x": min(1 - bw, x / W), "y": min(1 - bh, y / H), "w": bw, "h": bh, "ar": box.get("ar") or bw * W / (bh * H),
                          "source": "aprendida", "score": round(float(v), 3)})
    return distinct(sorted(found, key=lambda c: -c["score"]))[:3]


def overlap(a: dict, b: dict) -> float:
    """Quanto duas áreas coincidem (interseção sobre união)."""
    iw = min(a["x"] + a["w"], b["x"] + b["w"]) - max(a["x"], b["x"])
    ih = min(a["y"] + a["h"], b["y"] + b["h"]) - max(a["y"], b["y"])
    if iw <= 0 or ih <= 0:
        return 0.0
    return iw * ih / (a["w"] * a["h"] + b["w"] * b["h"] - iw * ih)


def distinct(cands: list[dict]) -> list[dict]:
    out: list[dict] = []
    for c in cands:
        if all(overlap(c, o) < 0.6 for o in out):
            out.append({**c, **{k: round(max(0.0, c[k]), 4) for k in ("x", "y", "w", "h")}, "ar": round(c["ar"], 3)})
    return out


def options(frames_bgr, refs, found: dict | None = None) -> list[dict]:
    """Recortes prováveis, do melhor para o pior: a câmera aprendida, a moldura detectada e o rosto."""
    learned = match(frames_bgr, refs) if refs else []
    good = [c for c in learned if c["score"] >= 0.75]
    found = found or None
    solid = [found] if found and found.get("source") == "moldura" and 1.2 <= found["ar"] <= 2 else []
    rest = [found] if found and not solid else []
    # A moldura só passa na frente quando a câmera aprendida concorda com ela (o recorte dela é mais justo)
    first = solid if solid and (not good or any(overlap(solid[0], c) >= 0.5 for c in good[:1])) else []
    return distinct(first + good + solid + rest)[:4]
