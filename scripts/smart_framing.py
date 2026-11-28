"""Sample a clip and report one horizontal face center (or null) per frame."""
import json
import os
import signal
import subprocess
import sys


def face_detector(cv2, min_height, first_frame):
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(4, 4))

    def recover_contrast(gray):
        mean, deviation = cv2.meanStdDev(gray)
        if mean.item() < 60 or deviation.item() < 32:
            return clahe.apply(gray)
        return gray

    model = os.environ.get("CUTSO_YUNET_MODEL")
    if model:
        try:
            height, width = first_frame.shape
            detector = cv2.FaceDetectorYN.create(model, "", (width, height), 0.65)

            def usable_faces(gray):
                height, width = gray.shape
                detector.setInputSize((width, height))
                _, faces = detector.detect(cv2.cvtColor(gray, cv2.COLOR_GRAY2BGR))
                if faces is None:
                    return []
                return [face[:4] for face in faces if face[3] >= min_height * height]

            def detect(gray):
                faces = usable_faces(gray)
                if faces:
                    return faces
                enhanced = recover_contrast(gray)
                return usable_faces(enhanced) if enhanced is not gray else faces

            # Verify the model at the actual sample dimensions.
            return detect, detect(first_frame)
        except (AttributeError, cv2.error):
            pass

    if not hasattr(cv2, "CascadeClassifier"):
        raise RuntimeError("Haar cascade is unavailable in this OpenCV version (use OpenCV 4.x)")
    frontal = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
    if frontal.empty():
        raise RuntimeError("YuNet and Haar cascade are unavailable")
    profile = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_profileface.xml")

    def usable_faces(cascade, frame, scale_step):
        min_pixels = frame.shape[0] * min_height
        minimum = max(1, int(min_pixels))
        boxes = cascade.detectMultiScale(frame, scaleFactor=scale_step, minNeighbors=5,
                                         minSize=(minimum, minimum))
        return [tuple(map(int, face)) for face in boxes if face[3] >= min_pixels]

    def detect(gray):
        faces = usable_faces(frontal, gray, 1.1)
        if faces:
            return faces
        enhanced = recover_contrast(gray)
        if enhanced is not gray:
            faces = usable_faces(frontal, enhanced, 1.1)
        if faces or profile.empty():
            return faces

        # Use a smaller working image for the two profile passes.
        scale = 0.75
        small = cv2.resize(enhanced, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
        small_width = small.shape[1]
        faces = usable_faces(profile, small, 1.2)
        for x, y, w, h in usable_faces(profile, cv2.flip(small, 1), 1.2):
            faces.append((small_width - x - w, y, w, h))
        if len(faces) > 1:
            # Opposite profile searches can report the same face.
            keep = cv2.dnn.NMSBoxes(faces, [1.0] * len(faces), 0.0, 0.3)
            faces = [faces[index] for index in keep]
        return [(x / scale, y / scale, w / scale, h / scale) for x, y, w, h in faces]

    return detect, detect(first_frame)


def analyze(video, start, duration, min_height, fps):
    import cv2
    import numpy as np

    cv2.setNumThreads(1)
    min_height = float(min_height)
    detect = None
    centers = []
    command = [
        "ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
        "-threads", "2", "-ss", start, "-t", duration,
        "-i", video, "-map", "0:v:0", "-filter_threads", "1",
        "-vf", f"setpts=PTS-STARTPTS,fps={fps}:round=up,scale=320:-2,format=gray",
        "-c:v", "pgm",
        "-threads", "1", "-f", "image2pipe", "pipe:1",
    ]
    with subprocess.Popen(command, stdout=subprocess.PIPE) as ffmpeg:
        try:
            frames = ffmpeg.stdout
            while header := frames.readline():
                if header != b"P5\n":
                    raise RuntimeError("invalid sample format")
                width, height = map(int, frames.readline().split())
                if frames.readline() != b"255\n":
                    raise RuntimeError("invalid sample format")
                pixels = frames.read(width * height)
                if len(pixels) != width * height:
                    raise RuntimeError("amostra incompleta")
                gray = np.frombuffer(pixels, dtype=np.uint8).reshape(height, width)
                if detect is None:
                    detect, detections = face_detector(cv2, min_height, gray)
                else:
                    detections = detect(gray)
                faces = [(float(x), float(x + w)) for x, _, w, _ in detections]
                center = None
                if faces:
                    left = min(face[0] for face in faces)
                    right = max(face[1] for face in faces)
                    if len(faces) == 1 or right - left <= height * 9 / 16:
                        center = min(1.0, max(0.0, (left + right) / (2 * width)))
                centers.append(center)
            if ffmpeg.wait() or not centers:
                raise RuntimeError("ffmpeg could not extract samples from the clip")
        finally:
            if ffmpeg.poll() is None:
                ffmpeg.kill()

    return {"width": width, "height": height, "centers": centers}


def terminate(_signum, _frame):
    raise SystemExit(1)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, terminate)
    try:
        print(json.dumps(analyze(*sys.argv[1:])))
    except ImportError:
        sys.exit("opencv-python-headless is not installed or could not be loaded")
    except Exception as error:
        sys.exit(str(error))
