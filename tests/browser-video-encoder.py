"""Benchmark-only JPEG to H.264 candidate encoder; binary input and output."""
import json
import resource
import struct
import sys
from fractions import Fraction
import av

width, height = map(int, sys.argv[1:3])
decoder = av.CodecContext.create('mjpeg', 'r')
decoder.thread_count = 1
encoder = av.CodecContext.create('libx264', 'w')
encoder.width, encoder.height = width, height
encoder.pix_fmt = 'yuv420p'
# Preserve JPEG full-range luma in the H.264 bitstream metadata.
encoder.color_range = 2
encoder.time_base = Fraction(1, 30)
encoder.framerate = Fraction(30, 1)
encoder.thread_count = 1
encoder.options = {'preset': 'ultrafast', 'tune': 'zerolatency', 'crf': '23', 'profile': 'baseline', 'x264-params': 'repeat-headers=1:keyint=30:scenecut=0'}
encoder.open()
start = resource.getrusage(resource.RUSAGE_SELF)
print(json.dumps({'ready': True, 'av': av.__version__}), file=sys.stderr, flush=True)

def read_exact(length):
    result = bytearray()
    while len(result) < length:
        chunk = sys.stdin.buffer.read(length - len(result))
        if not chunk:
            if result:
                raise EOFError('Partial benchmark frame')
            return None
        result.extend(chunk)
    return result

while header := read_exact(8):
    index, length = struct.unpack('!II', header)
    frame, = decoder.decode(av.Packet(read_exact(length)))
    frame = frame.reformat(width=width, height=height, format='yuv420p')
    frame.color_range = 2
    frame.pts, frame.time_base = index, Fraction(1, 30)
    for packet in encoder.encode(frame):
        payload = bytes([packet.is_keyframe]) + bytes(packet)
        sys.stdout.buffer.write(struct.pack('!II', index, len(payload)) + payload)
        sys.stdout.buffer.flush()
assert not encoder.encode(None), 'Zero-latency candidate must not retain frames'
end = resource.getrusage(resource.RUSAGE_SELF)
print(json.dumps({'cpuSeconds': end.ru_utime + end.ru_stime - start.ru_utime - start.ru_stime}), file=sys.stderr, flush=True)
